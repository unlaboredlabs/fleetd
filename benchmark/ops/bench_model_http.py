"""One dispatch's loopback HTTP adapter. No upstream sockets or provider credentials."""

import asyncio
import json
import math
import secrets

import h11


NATIVE = ('codex', 'gpt-6.3-astra', 'medium')
PATHS = {'codex': '/v1/responses', 'messages': '/v1/messages', 'chat': '/v1/chat/completions'}
FIELDS = {
    'codex': {'input', 'instructions', 'max_output_tokens', 'parallel_tool_calls', 'prompt_cache_key',
              'reasoning', 'store', 'text', 'include', 'truncation', 'service_tier'},
    'messages': {'messages', 'system', 'max_tokens', 'stop_sequences', 'top_k', 'output_config', 'thinking'},
    'chat': {'messages', 'max_tokens', 'max_completion_tokens', 'parallel_tool_calls', 'reasoning_effort',
             'response_format', 'stop', 'stream_options'},
}
COMMON = {'model', 'stream', 'tools', 'tool_choice', 'temperature', 'top_p'}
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
    for tool in tools:
        require(isinstance(tool, dict))
        if api == 'messages':
            require(tool.keys() <= {'name', 'description', 'input_schema', 'cache_control'})
        else:
            require(tool.get('type') in ('function', 'custom'))
    choice = payload.get('tool_choice')
    if isinstance(choice, dict):
        require(choice.get('type') in ('function', 'custom', 'auto', 'any', 'tool', 'none'))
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
