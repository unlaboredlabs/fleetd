"""One dispatch's loopback HTTP adapter. No upstream sockets or provider credentials."""

import asyncio
import json
import math
import re
import secrets

import h11


NATIVE = ('codex', 'gpt-6.3-astra', 'medium')
PATHS = {'codex': '/v1/responses', 'messages': '/v1/messages', 'chat': '/v1/chat/completions'}
FIELDS = {
    'codex': {'input', 'instructions', 'max_output_tokens', 'parallel_tool_calls', 'prompt_cache_key',
              'reasoning', 'store', 'text', 'include', 'truncation', 'service_tier', 'client_metadata'},
    'messages': {'messages', 'system', 'max_tokens', 'stop_sequences', 'top_k', 'output_config', 'thinking'},
    'chat': {'messages', 'max_tokens', 'max_completion_tokens', 'parallel_tool_calls', 'reasoning_effort',
             'response_format', 'stop', 'stream_options'},
}
COMMON = {'model', 'stream', 'tools', 'tool_choice', 'temperature', 'top_p'}
CODEX_METADATA = {'x-codex-window-id', 'turn_id', 'x-codex-turn-metadata', 'thread_id',
                  'root_turn_id', 'x-codex-installation-id', 'session_id'}
REQUEST_LIMIT = 8 * 1024 * 1024


def require(condition):
    if not condition:
        raise ValueError('invalid Bench message')


def parse(text):
    def unique(pairs):
        result = dict(pairs)
        require(len(result) == len(pairs))
        return result

    def number(value):
        result = float(value)
        require(math.isfinite(result))
        return result

    require(isinstance(text, str))
    value = json.loads(text, object_pairs_hook=unique, parse_constant=number, parse_float=number)
    require(isinstance(value, dict))
    return value


def validate_named(tool):
    require(isinstance(tool['name'], str) and re.fullmatch('[A-Za-z0-9_-]{1,128}', tool['name']))
    description = tool.get('description', '')
    require(isinstance(description, str) and len(description.encode()) <= 16384)


def validate_function(tool):
    require(isinstance(tool, dict) and tool.get('type') == 'function')
    require(tool.keys() <= {'type', 'name', 'description', 'parameters', 'strict'})
    validate_named(tool)
    require(isinstance(tool.get('strict', False), bool))
    schema = tool.get('parameters', {})
    require(isinstance(schema, dict))
    require(len(json.dumps(schema, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode()) <= 65536)


def validate_custom(tool):
    require(tool.keys() <= {'type', 'name', 'description', 'format'})
    validate_named(tool)
    spec = tool.get('format')
    if spec is None or spec == {'type': 'text'}:
        return
    require(isinstance(spec, dict) and spec.keys() == {'type', 'syntax', 'definition'})
    require(spec['type'] == 'grammar' and spec['syntax'] in ('lark', 'regex'))
    require(isinstance(spec['definition'], str) and 1 <= len(spec['definition'].encode()) <= 65536)


def validate_namespace(namespace):
    require(namespace.keys() <= {'type', 'name', 'description', 'tools'})
    validate_named(namespace)
    children = namespace['tools']
    require(isinstance(children, list) and 1 <= len(children) <= 128)
    for child in children:
        validate_function(child)


def validate(payload, assignment):
    api = assignment['api']
    require(payload.keys() <= COMMON | FIELDS[api] and payload['model'] == assignment['model'])
    config = {'codex': 'reasoning', 'messages': 'output_config'}.get(api)
    options = payload.get(config, {}) if config else payload
    key = 'effort' if config else 'reasoning_effort'
    require(isinstance(options, dict) and options.get(key) == assignment['effort'])
    require(assignment['effort'] is not None or key not in options)
    require(payload.get('store', False) is False)
    tools = payload.get('tools', [])
    require(isinstance(tools, list))
    if api == 'codex':
        metadata = payload.get('client_metadata', {})
        require(isinstance(metadata, dict) and metadata.keys() <= CODEX_METADATA)
        require(all(isinstance(value, str) and len(value.encode()) <= 4096 for value in metadata.values()))
        require(len(tools) <= 256)
    for tool in tools:
        require(isinstance(tool, dict))
        if api == 'messages':
            require(tool.keys() <= {'name', 'description', 'input_schema', 'cache_control'})
        elif api == 'codex':
            if tool.get('type') == 'namespace':
                validate_namespace(tool)
            elif tool.get('type') == 'custom':
                validate_custom(tool)
            else:
                validate_function(tool)
        else:
            require(tool.get('type') in ('function', 'custom'))
    choice = payload.get('tool_choice')
    if isinstance(choice, dict):
        require(choice.get('type') in ('function', 'custom', 'auto', 'any', 'tool', 'none'))
        if api == 'codex':
            if choice['type'] in ('auto', 'any', 'none'):
                require(choice.keys() == {'type'})
            else:
                require(choice.keys() == {'type', 'name'})
                validate_named(choice)
    else:
        require(choice in (None, 'auto', 'none', 'required'))
    items = payload['input' if api == 'codex' else 'messages']
    require(isinstance(items, list) or (api == 'codex' and isinstance(items, str)))
    if isinstance(items, list):
        for item in items:
            require(isinstance(item, dict))
            if api == 'codex':
                require(item.get('type', 'message') in ('message', 'reasoning', 'function_call',
                        'function_call_output', 'custom_tool_call', 'custom_tool_call_output'))
            for content in (item.get('content'), item.get('output')):
                if content is not None and not isinstance(content, str):
                    require(isinstance(content, list))
                    for part in content:
                        require(isinstance(part, dict) and part.get('type') in
                                ('text', 'input_text', 'output_text', 'tool_use', 'tool_result', 'thinking'))
                        if part['type'] == 'tool_result':
                            require(isinstance(part.get('content'), str))


class Exchange:
    def __init__(self, reader, writer, assignment):
        self.reader, self.writer = reader, writer
        self.assignment = assignment
        self.http = h11.Connection(h11.SERVER)
        self.started = self.cancelled = self.uploaded = False
        self.size = 0

    async def read(self, token):
        body = bytearray()
        request = None
        while True:
            event = self.http.next_event()
            if event is h11.NEED_DATA:
                self.http.receive_data(await self.reader.read(16384))
            elif isinstance(event, h11.Request):
                request = event
                headers = dict(request.headers)
                require(len(headers) == len(request.headers) and b'content-encoding' not in headers)
                auth = headers.get(b'authorization', b'')
                if self.assignment['api'] == 'messages' and b'x-api-key' in headers:
                    require(not auth)
                    auth = b'Bearer ' + headers[b'x-api-key']
                require(secrets.compare_digest(auth, b'Bearer ' + token.encode()))
            elif isinstance(event, h11.Data):
                body.extend(event.data)
                require(len(body) <= REQUEST_LIMIT)
            else:
                require(isinstance(event, h11.EndOfMessage) and not event.headers)
                break
        if request.method == b'GET' and request.target == b'/v1/models' and not body:
            self.respond(200, 'application/json')
            self.write(h11.Data(data=json.dumps({'object': 'list', 'data': [
                {'id': self.assignment['model'], 'object': 'model'}]}).encode()))
            self.write(h11.EndOfMessage())
            return None
        require(request.method == b'POST' and request.target == PATHS[self.assignment['api']].encode())
        require(headers.get(b'content-type', b'').split(b';')[0].lower() == b'application/json')
        validate(parse(body.decode()), self.assignment)
        return body

    def write(self, event):
        if not self.cancelled and not self.writer.is_closing():
            self.writer.write(self.http.send(event))

    def respond(self, status, content_type):
        self.started = True
        self.write(h11.Response(status_code=status, headers=[
            ('Content-Type', content_type), ('Connection', 'close')]))

    async def run(self, bridge, token):
        try:
            try:
                body = await asyncio.wait_for(self.read(token), timeout=10)
            except (ValueError, KeyError, TypeError, RecursionError, h11.RemoteProtocolError):
                self.writer.write(b'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
                return
            if body is not None:
                await bridge.request(self, body)
        except (OSError, TimeoutError):
            pass
        finally:
            self.writer.close()
