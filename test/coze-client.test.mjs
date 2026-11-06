import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { CozeClient, CozeErrorCode } from '../src/coze-client.js';

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function writeSse(res, events) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [event, data] of events) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  res.end();
}

const client = (baseUrl, extra = {}) => new CozeClient({ baseUrl, token: 'pat_test', botId: '7400', ...extra });

test('正常流式：只取 type=answer，返回会话 ID', async () => {
  let captured;
  await withServer(
    (req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        captured = { url: req.url, body: JSON.parse(body), auth: req.headers.authorization };
        writeSse(res, [
          ['conversation.message.delta', { conversation_id: 'conv_1', chat_id: 'chat_1', type: 'answer', content: '您好，' }],
          ['conversation.message.completed', { conversation_id: 'conv_1', chat_id: 'chat_1', type: 'answer', content: '您好，我们支持七天无理由退货。' }],
          ['conversation.message.completed', { conversation_id: 'conv_1', type: 'tool_response', content: 'ignored' }],
          ['conversation.chat.completed', { conversation_id: 'conv_1', chat_id: 'chat_1', usage: { token_count: 42 } }],
          ['done', {}],
        ]);
      });
    },
    async (baseUrl) => {
      const c = client(baseUrl);
      const res = await c.reply({ userId: 'guoway_abc', text: '怎么退货', variables: { tenant_name: '果唯云' } });
      assert.equal(res.text, '您好，我们支持七天无理由退货。');
      assert.equal(res.conversationId, 'conv_1');
      assert.equal(res.chatId, 'chat_1');
      assert.deepEqual(res.usage, { token_count: 42 });

      assert.equal(captured.auth, 'Bearer pat_test');
      assert.equal(captured.body.bot_id, '7400');
      assert.equal(captured.body.user_id, 'guoway_abc');
      assert.equal(captured.body.stream, true);
      assert.equal(captured.body.auto_save_history, true);
      assert.equal(captured.body.custom_variables.tenant_name, '果唯云');
      assert.equal(captured.body.additional_messages[0].role, 'user');
    },
  );
});

test('conversation_id 走 query 参数', async () => {
  let url;
  await withServer(
    (req, res) => {
      url = req.url;
      req.resume();
      req.on('end', () => writeSse(res, [['conversation.message.completed', { type: 'answer', content: 'ok' }], ['done', {}]]));
    },
    async (baseUrl) => {
      await client(baseUrl).reply({ userId: 'u', conversationId: 'conv_9', text: 'hi' });
      assert.match(url, /conversation_id=conv_9/);
    },
  );
});

test('只有 delta 时回退拼接 delta', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () =>
        writeSse(res, [
          ['conversation.message.delta', { type: 'answer', content: '分段' }],
          ['conversation.message.delta', { type: 'answer', content: '拼接' }],
          ['done', {}],
        ]),
      );
    },
    async (baseUrl) => {
      const res = await client(baseUrl).reply({ userId: 'u', text: 'hi' });
      assert.equal(res.text, '分段拼接');
    },
  );
});

test('conversation.chat.failed 抛 CHAT_FAILED', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => writeSse(res, [['conversation.chat.failed', { last_error: { code: 4000, msg: 'bad' } }], ['done', {}]]));
    },
    async (baseUrl) => {
      await assert.rejects(client(baseUrl).reply({ userId: 'u', text: 'hi' }), (err) => err.code === CozeErrorCode.CHAT_FAILED);
    },
  );
});

test('429 映射为可重试的 RATE_LIMIT', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 4029, msg: 'rate limit' }));
      });
    },
    async (baseUrl) => {
      await assert.rejects(client(baseUrl).reply({ userId: 'u', text: 'hi' }), (err) => {
        assert.equal(err.code, CozeErrorCode.RATE_LIMIT);
        assert.equal(err.retryable, true);
        return true;
      });
    },
  );
});

test('4016 映射为 CONVERSATION_BUSY', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 4016, msg: 'conversation is running' }));
      });
    },
    async (baseUrl) => {
      await assert.rejects(client(baseUrl).reply({ userId: 'u', text: 'hi' }), (err) => {
        assert.equal(err.code, CozeErrorCode.CONVERSATION_BUSY);
        return true;
      });
    },
  );
});

test('401 映射为 TOKEN_EXPIRED', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 4100, msg: 'unauthorized' }));
      });
    },
    async (baseUrl) => {
      await assert.rejects(client(baseUrl).reply({ userId: 'u', text: 'hi' }), (err) => err.code === CozeErrorCode.TOKEN_EXPIRED);
    },
  );
});

test('403 映射为 FORBIDDEN', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 4100, msg: 'forbidden' }));
      });
    },
    async (baseUrl) => {
      await assert.rejects(client(baseUrl).reply({ userId: 'u', text: 'hi' }), (err) => err.code === CozeErrorCode.FORBIDDEN);
    },
  );
});

test('响应超时抛 TIMEOUT', async () => {
  await withServer(
    () => {
      // 永不响应
    },
    async (baseUrl) => {
      const c = client(baseUrl, { requestTimeoutMs: 400 });
      await assert.rejects(c.reply({ userId: 'u', text: 'hi', timeoutMs: 400 }), (err) => {
        assert.equal(err.code, CozeErrorCode.TIMEOUT);
        return true;
      });
    },
  );
});

test('空回复抛 EMPTY', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => writeSse(res, [['conversation.chat.completed', {}], ['done', {}]]));
    },
    async (baseUrl) => {
      await assert.rejects(client(baseUrl).reply({ userId: 'u', text: 'hi' }), (err) => err.code === CozeErrorCode.EMPTY);
    },
  );
});

test('CRLF 分帧的 SSE 流可正常解析', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: conversation.message.delta\r\ndata: {"conversation_id":"conv_crlf","type":"answer","content":"CRLF"}\r\n\r\n');
        res.write('event: conversation.message.completed\r\ndata: {"conversation_id":"conv_crlf","type":"answer","content":"CRLF 分帧正常"}\r\n\r\n');
        res.write('event: done\r\ndata: {}\r\n\r\n');
        res.end();
      });
    },
    async (baseUrl) => {
      const res = await client(baseUrl).reply({ userId: 'u', text: 'hi' });
      assert.equal(res.text, 'CRLF 分帧正常');
      assert.equal(res.conversationId, 'conv_crlf');
    },
  );
});

test('错误响应体挂死时按超时中止，不永久悬挂', async () => {
  await withServer(
    (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        // 故意不 end：读 body 会挂住，应由超时 abort  terminate
      });
    },
    async (baseUrl) => {
      const c = client(baseUrl, { requestTimeoutMs: 400 });
      await assert.rejects(c.reply({ userId: 'u', text: 'hi', timeoutMs: 400 }), (err) =>
        err.code === CozeErrorCode.NETWORK || err.code === CozeErrorCode.TIMEOUT,
      );
    },
  );
});
