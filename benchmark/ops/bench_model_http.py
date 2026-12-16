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


def identifier(value):
    require(isinstance(value, str) and re.fullmatch('[A-Za-z0-9_-]{1,128}', value))


def validate_named(tool):
    identifier(tool['name'])
    description = tool.get('description', '')
    require(isinstance(description, str) and len(description.encode()) <= 16384)


def validate_function(tool, *, nested=False):
    require(isinstance(tool, dict))
    if nested:
        require('type' not in tool)
    else:
        require(tool.get('type') == 'function')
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


def shape(value, required, optional=''):
    keys = set(required.split())
    require(isinstance(value, dict) and keys <= value.keys() <= keys.union(optional.split()))


def chat_text(content):
    if isinstance(content, str):
        return
    require(isinstance(content, list) and content)
    for part in content:
        shape(part, 'type text')
        require(part['type'] == 'text' and isinstance(part['text'], str))


def chat_call(call, *, indexed=False):
    shape(call, 'id type function index' if indexed else 'id type function')
    identifier(call['id'])
    require(call['type'] == 'function')
    function = call['function']
    shape(function, 'name arguments')
    identifier(function['name'])
    require(isinstance(function['arguments'], str))


def chat_calls(calls):
    require(isinstance(calls, list) and calls)
    for call in calls:
        chat_call(call)


def chat_message(message):
    require(isinstance(message, dict))
    role = message['role']
    if role == 'assistant' and 'tool_calls' in message:
        shape(message, 'role tool_calls', 'content')
        chat_calls(message['tool_calls'])
        if message.get('content') is not None:
            chat_text(message['content'])
    elif role == 'tool':
        shape(message, 'role tool_call_id content')
        identifier(message['tool_call_id'])
        chat_text(message['content'])
    else:
        shape(message, 'role content')
        require(role in ('system', 'developer', 'user', 'assistant'))
        chat_text(message['content'])


def validate_chat(payload, assignment):
    shape(payload, 'model reasoning_effort messages stream', 'stream_options tools tool_choice')
    require(payload['model'] == assignment['model'] == NATIVE[1])
    require(payload['reasoning_effort'] == assignment['effort'] == NATIVE[2])
    require(isinstance(payload['stream'], bool))
    if payload['stream']:
        options = payload['stream_options']
        shape(options, 'include_usage')
        require(options['include_usage'] is True)
    else:
        require('stream_options' not in payload)
    require(isinstance(payload['messages'], list) and payload['messages'])
    for message in payload['messages']:
        chat_message(message)
    names = set()
    if 'tools' in payload:
        tools = payload['tools']
        require(isinstance(tools, list) and 1 <= len(tools) <= 128)
        for tool in tools:
            shape(tool, 'type function')
            require(tool['type'] == 'function')
            validate_function(tool['function'], nested=True)
            name = tool['function']['name']
            require(name not in names)
            names.add(name)
    if 'tool_choice' in payload:
        require(names)
        choice = payload['tool_choice']
        if isinstance(choice, dict):
            shape(choice, 'type function')
            shape(choice['function'], 'name')
            require(choice['type'] == 'function' and choice['function']['name'] in names)
        else:
            require(choice in ('auto', 'none', 'required'))


def validate(payload, assignment):
    api = assignment['api']
    if api == 'chat':
        return validate_chat(payload, assignment)
    require(payload.keys() <= COMMON | FIELDS[api] and payload['model'] == assignment['model'])
    config = {'codex': 'reasoning', 'messages': 'output_config'}[api]
    options = payload.get(config, {})
    require(isinstance(options, dict) and options.get('effort') == assignment['effort'])
    require(assignment['effort'] is not None or 'effort' not in options)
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


def count(value):
    require(type(value) is int and value >= 0)
    return value


def chat_usage(usage):
    shape(usage, 'prompt_tokens completion_tokens total_tokens', 'completion_tokens_details')
    prompt = count(usage['prompt_tokens'])
    completion = count(usage['completion_tokens'])
    require(count(usage['total_tokens']) == prompt + completion)
    if 'completion_tokens_details' in usage:
        details = usage['completion_tokens_details']
        shape(details, 'reasoning_tokens')
        require(count(details['reasoning_tokens']) <= completion)


def chat_choice(choices, field):
    require(isinstance(choices, list) and len(choices) == 1)
    choice = choices[0]
    shape(choice, 'index finish_reason ' + field, 'logprobs')
    require(count(choice['index']) == 0 and choice.get('logprobs') is None)
    return choice[field], choice['finish_reason']


def chat_finish(reason, calls):
    require(reason == 'tool_calls' if calls else reason in ('stop', 'length'))


class ChatResponse:
    """Release only validated plain bodies or complete validated SSE events."""

    separator = re.compile(rb'\r?\n\r?\n')

    def __init__(self, stream):
        self.stream = stream
        self.pending = bytearray()
        self.output = asyncio.Queue()
        self.identity = None
        self.phase = 'first'
        self.text = False
        self.calls = 0

    def start(self, status, mime):
        require(status == 200 and mime == ('text/event-stream' if self.stream else 'application/json'))

    def envelope(self, raw):
        body = parse(raw.decode())
        shape(body, 'id created model object choices usage')
        require(isinstance(body['id'], str) and body['id'] and body['model'] == NATIVE[1])
        require(body['object'] == ('chat.completion.chunk' if self.stream else 'chat.completion'))
        identity = body['id'], count(body['created'])
        require(self.identity is None or self.identity == identity)
        self.identity = identity
        return body['choices'], body['usage']

    def delta(self, delta):
        first = self.phase == 'first'
        shape(delta, 'role' if first else '', 'content refusal tool_calls')
        require(not first or delta['role'] == 'assistant')
        require(delta.get('refusal') is None)
        content = delta.get('content')
        require(content is None or isinstance(content, str))
        require(first or content is not None or 'tool_calls' in delta)
        self.text |= content is not None
        if 'tool_calls' in delta:
            calls = delta['tool_calls']
            require(isinstance(calls, list) and calls)
            for call in calls:
                require(isinstance(call, dict))
                index = count(call['index'])
                if index == self.calls:
                    chat_call(call, indexed=True)
                    self.calls += 1
                else:
                    require(index < self.calls)
                    shape(call, 'index function')
                    shape(call['function'], 'arguments')
                    require(isinstance(call['function']['arguments'], str))
        self.phase = 'output'

    def event(self, line):
        require(line.startswith(b'data: ') and b'\r' not in line and b'\n' not in line)
        if self.phase == 'done':
            require(line == b'data: [DONE]')
            self.phase = 'end'
            return
        require(self.phase != 'end')
        choices, usage = self.envelope(line[6:])
        if self.phase == 'usage':
            require(choices == [])
            chat_usage(usage)
            self.phase = 'done'
            return
        require(usage is None)
        delta, reason = chat_choice(choices, 'delta')
        if reason is None:
            self.delta(delta)
        else:
            require(delta == {} and (self.text or self.calls))
            chat_finish(reason, self.calls)
            self.phase = 'usage'

    def feed(self, raw):
        start = max(0, len(self.pending) - 3)
        self.pending.extend(raw)
        if not self.stream:
            return b''
        consumed = 0
        while match := self.separator.search(self.pending, start):
            self.event(self.pending[consumed:match.start()])
            consumed = start = match.end()
        result = bytes(self.pending[:consumed])
        del self.pending[:consumed]
        require(self.phase != 'end' or not self.pending)
        return result

    def finish(self):
        if self.stream:
            require(self.phase == 'end' and not self.pending)
            return b''
        choices, usage = self.envelope(self.pending)
        chat_usage(usage)
        message, reason = chat_choice(choices, 'message')
        shape(message, 'role content', 'refusal tool_calls')
        require(message['role'] == 'assistant' and message.get('refusal') is None)
        calls = 'tool_calls' in message
        if calls:
            chat_calls(message['tool_calls'])
        require(isinstance(message['content'], str) or (calls and message['content'] is None))
        chat_finish(reason, calls)
        return bytes(self.pending)


class Exchange:
    def __init__(self, reader, writer, assignment):
        self.reader, self.writer = reader, writer
        self.assignment = assignment
        self.http = h11.Connection(h11.SERVER)
        self.started = self.cancelled = self.uploaded = False
        self.size = 0
        self.chat = None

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
        payload = parse(body.decode())
        validate(payload, self.assignment)
        if self.assignment['api'] == 'chat':
            self.chat = ChatResponse(payload['stream'])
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
