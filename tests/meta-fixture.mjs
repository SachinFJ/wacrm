import assert from 'node:assert/strict';

const originalFetch = globalThis.fetch;
let templateSyncs = 0;
const throttled = new Set();
globalThis.fetch = async (input, init) => {
  const address = new URL(input instanceof Request ? input.url : input);
  if (address.hostname !== 'graph.facebook.com') return originalFetch(input, init);
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-token');
  const [, version, id, action] = address.pathname.split('/');
  assert.equal(version, 'v24.0');
  if (!action) return Response.json({ id, display_phone_number: '+91 90000 00010' });
  if (action === 'subscribed_apps') {
    assert.equal(init.method, 'POST');
    return Response.json({ success: true });
  }
  if (action === 'message_templates') {
    if (address.searchParams.get('after') === 'next-template-page') {
      return Response.json({ data: [{
        id: '555003', name: 'welcome_offer', status: templateSyncs === 1 ? 'PENDING' : 'APPROVED',
        category: 'MARKETING', language: 'en_US', components: [{ type: 'BODY', text: 'Our latest offer is ready.' }],
      }] });
    }
    templateSyncs++;
    const next = address.toString() + '&after=next-template-page';
    const data = [
      {
        id: '555001', name: 'order_ready', status: 'APPROVED', category: 'UTILITY', language: 'en',
        parameter_format: 'NAMED', components: [{ type: 'BODY', text: 'Order {{order_id}} is ready.' }],
      },
      {
        id: '555002', name: 'login_code', status: 'APPROVED', category: 'AUTHENTICATION', language: 'en',
        parameter_format: 'POSITIONAL', components: [{ type: 'BODY', text: '{{1}} is your verification code. Support: {{2}}.' },
          { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp{{1}}' }] }],
      },
    ];
    const paging = templateSyncs === 3 ? { next } : { next, cursors: { after: 'next-template-page' } };
    return Response.json({ data, paging });
  }
  if (action === 'messages') {
    assert.equal(init.method, 'POST');
    assert.equal(id, '123451234512');
    const message = JSON.parse(init.body);
    assert.equal(message.messaging_product, 'whatsapp');
    assert.match(message.biz_opaque_callback_data, /^[0-9a-f-]{36}$/);
    if (message.recipient) {
      assert.equal(message.recipient, 'US.12345678901234567');
      assert.equal(message.to, undefined);
      assert.equal(message.type, 'text');
      assert.equal(message.text.body, 'Reply to username');
      return Response.json({ messages: [{ id: 'wamid.mock.' + message.biz_opaque_callback_data }] });
    }
    if (message.type === 'text' && message.text.body === 'Reply using saved number') {
      assert.equal(message.to, '12025550112');
      return Response.json({ messages: [{ id: 'wamid.mock.' + message.biz_opaque_callback_data }] });
    }
    assert.equal(message.to, '919000012345');
    if (message.type === 'text') {
      assert.equal(message.text.body, 'Reply');
    } else if (message.template.name === 'login_code') {
      assert.equal(message.template.components[0].type, 'body');
      const code = message.template.components[0].parameters[0].text;
      assert.match(code, /^\d{6}$/);
      assert.deepEqual(message.template.components[0].parameters, [{ type: 'text', text: code }, { type: 'text', text: 'support@example.com' }]);
      assert.deepEqual(message.template.components[1], { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] });
    } else if (message.template.name === 'welcome_offer') {
      assert.equal(message.type, 'template');
      assert.deepEqual(message.template.language, { code: 'en_US' });
      assert.deepEqual(message.template.components, []);
    } else {
      assert.equal(message.template.name, 'order_ready');
      const parameters = message.template.components[0].parameters;
      const order = parameters[0].text;
      assert.deepEqual(parameters, [{ parameter_name: 'order_id', type: 'text', text: order }]);
      if (order === 'R-REJECTED') {
        return Response.json({ error: { code: 132012, message: 'Invalid template parameter' } }, { status: 400 });
      }
      if (order === 'R-INTERRUPTED') {
        return Response.json({ error: { message: 'Temporarily unavailable' } }, { status: 503 });
      }
      if (order === 'R-THROTTLED') {
        if (!throttled.has(message.biz_opaque_callback_data)) {
          throttled.add(message.biz_opaque_callback_data);
          return Response.json({ error: { code: 130429, message: 'Rate limit hit' } }, { status: 429 });
        }
      } else assert.equal(order, 'R-47');
    }
    return Response.json({ messages: [{ id: 'wamid.mock.' + message.biz_opaque_callback_data }] });
  }
  throw new Error('Unexpected Meta request: ' + address.pathname);
};
