import assert from 'node:assert/strict';
import https from 'node:https';
import { Resolver } from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const resolve4 = Resolver.prototype.resolve4;
Resolver.prototype.resolve4 = function (host, ...args) {
  if (host === 'callback.test.example') return Promise.resolve(['8.8.8.8']);
  if (host === 'private.test.example') return Promise.resolve(['192.168.1.8']);
  return resolve4.call(this, host, ...args);
};
const httpsRequest = https.request;
https.request = (url, options, receive) => {
  if (url.hostname !== 'callback.test.example') return httpsRequest(url, options, receive);
  assert.equal(options.method, 'POST');
  assert.equal(options.agent, false);
  options.lookup(url.hostname, { family: 4 }, (error, address, family) => {
    assert.equal(error, null);
    assert.equal(address, '8.8.8.8');
    assert.equal(family, 4);
  });
  const request = new EventEmitter();
  request.end = body => {
    appendFileSync(join(process.env.CRM_DATA_DIR, 'callback-test.ndjson'), JSON.stringify({ body, headers: options.headers }) + '\n');
    receive({ statusCode: 204, destroy() {} });
  };
  return request;
};
syncBuiltinESMExports();

const originalFetch = globalThis.fetch;
let templateSyncs = 0;
const throttled = new Set();
const profilePhoneId = '123456789012345';
const businessProfile = { description: 'Original shop description', websites: ['https://shop.example'] };
let requestedName;
globalThis.fetch = async (input, init) => {
  const address = new URL(input instanceof Request ? input.url : input);
  if (address.hostname !== 'graph.facebook.com') return originalFetch(input, init);
  const [, version, id, action] = address.pathname.split('/');
  const headers = new Headers(init?.headers);
  assert.equal(headers.get('authorization'), id === 'upload:profile-photo' ? 'OAuth test-token' : 'Bearer test-token');
  assert.equal(version, 'v24.0');
  if (id === 'app') return Response.json({ id: '111222333444' });
  if (id === '111222333444' && action === 'uploads') {
    assert.equal(init.method, 'POST');
    assert.equal(address.searchParams.get('file_type'), 'image/png');
    assert.equal(address.searchParams.get('file_name'), 'profile.png');
    return Response.json({ id: 'upload:profile-photo?sig=mock' });
  }
  if (id === 'upload:profile-photo') {
    assert.equal(init.method, 'POST');
    assert.equal(headers.get('file_offset'), '0');
    assert.equal(address.searchParams.get('sig'), 'mock');
    assert.equal(Buffer.from(init.body).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    return Response.json({ h: '4::profile-photo-handle' });
  }
  if (id === profilePhoneId && action === 'whatsapp_business_profile') {
    if (init.method === 'GET') return Response.json({ data: [businessProfile] });
    const { messaging_product, profile_picture_handle, ...updates } = JSON.parse(init.body);
    assert.equal(messaging_product, 'whatsapp');
    assert.equal(profile_picture_handle, '4::profile-photo-handle');
    assert.deepEqual(updates, { description: 'Customer support', websites: ['https://shop.example', 'https://help.example'] });
    Object.assign(businessProfile, updates, { profile_picture_url: 'https://pps.whatsapp.net/profile.jpg' });
    return Response.json({ success: true });
  }
  if (id === profilePhoneId && !action) {
    if (init.method === 'POST') {
      assert.equal(init.body, undefined);
      requestedName = address.searchParams.get('new_display_name');
      assert.equal(requestedName, 'Field Service & Support');
      return Response.json({ success: true });
    }
    return Response.json({ id, display_phone_number: '+91 90000 00010', verified_name: 'Field Service',
      name_status: 'APPROVED', new_display_name: requestedName, new_name_status: requestedName && 'PENDING_REVIEW' });
  }
  if (!action) return Response.json({ id, display_phone_number: '+91 90000 00010' });
  if (action === 'subscribed_apps') {
    assert.equal(init.method, 'POST');
    return Response.json({ success: true });
  }
  if (action === 'message_templates') {
    if (id === '321321321321') {
      if (init.method === 'POST') {
        const { name, category, components } = JSON.parse(init.body);
        assert.equal(name, 'submit_review');
        assert.equal(category, 'UTILITY');
        assert.deepEqual(components, [{ type: 'BODY', text: 'Order {{1}} is ready.', example: { body_text: [['R-47']] } }]);
        return Response.json({ id: '555005', status: 'PENDING', category });
      }
      return Response.json({ data: [{
        id: '555004', name: 'rich_update', category: 'UTILITY', status: 'APPROVED', language: 'en',
        components: [{ type: 'HEADER', format: 'DOCUMENT' }, { type: 'BODY', text: 'Invoice {{1}} is ready.' },
          { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Help' }, { type: 'URL', text: 'View order', url: 'https://shop.example/orders/{{1}}' }] }],
      }] });
    }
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
  if (action === 'media') {
    assert.equal(init.method, 'POST');
    assert.equal(init.body.get('type'), 'application/pdf');
    assert.equal(init.body.get('messaging_product'), 'whatsapp');
    assert.match(await init.body.get('file').text(), /^%PDF-/);
    return Response.json({ id: '987654321' });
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
    } else if (message.template.name === 'rich_update') {
      assert.deepEqual(message.template.components, [
        { type: 'header', parameters: [{ type: 'document', document: { id: '987654321', filename: 'invoice.pdf' } }] },
        { type: 'body', parameters: [{ type: 'text', text: 'R-47' }] },
        { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'R-47' }] },
      ]);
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
