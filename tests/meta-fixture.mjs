import assert from 'node:assert/strict';

const originalFetch = globalThis.fetch;
let templateSyncs = 0;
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
        components: [{ type: 'BODY', text: '{{1}} is your verification code.' }, { type: 'BUTTONS', buttons: [{ type: 'OTP' }] }],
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
    assert.equal(message.to, '919000012345');
    assert.match(message.biz_opaque_callback_data, /^[0-9a-f-]{36}$/);
    if (message.type === 'text') {
      assert.equal(message.text.body, 'Reply');
    } else if (message.template.name === 'login_code') {
      assert.equal(message.template.components[0].type, 'body');
      const code = message.template.components[0].parameters[0].text;
      assert.match(code, /^\d{6}$/);
      assert.deepEqual(message.template.components[1], { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] });
    } else {
      assert.equal(message.template.name, 'order_ready');
      assert.deepEqual(message.template.components[0].parameters, [{ parameter_name: 'order_id', type: 'text', text: 'R-47' }]);
    }
    return Response.json({ messages: [{ id: 'wamid.mock.' + message.biz_opaque_callback_data }] });
  }
  throw new Error('Unexpected Meta request: ' + address.pathname);
};
