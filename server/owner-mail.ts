import { randomUUID } from 'node:crypto';
import { z } from 'zod';

type SendOwnerCode = (email: string, code: string) => Promise<void>;

const origins = new Set([
  'https://api.zeptomail.in', 'https://api.zeptomail.com', 'https://api.zeptomail.eu', 'https://api.zeptomail.com.au',
  'https://zeptomail.zoho.com',
  'https://cpaas.zoho.in', 'https://cpaas.zoho.com', 'https://cpaas.zoho.eu', 'https://cpaas.zoho.com.au',
  'https://cpaas.zoho.jp', 'https://cpaas.zoho.com.cn',
]);

const acceptedMail = z.object({
  object: z.literal('email').optional(),
  request_id: z.string().trim().min(1),
  data: z.tuple([z.object({ code: z.enum(['EM_101', 'EM_104']) })]),
  error: z.null().optional(),
});

export function ownerCodeMail(): { required: boolean; send?: SendOwnerCode } {
  const token = process.env.ZEPTO_API_TOKEN?.trim();
  const sender = process.env.SENDER_EMAIL?.trim();
  const regionalUrl = process.env.ZEPTO_BASE_URL?.trim();
  // Partial configuration must still require email verification.
  const required = Boolean(token || sender || regionalUrl);
  const apiKey = token?.replace(/^Zoho-enczapikey\s+/i, '');
  const from = z.email().max(254).safeParse(sender);
  const origin = (regionalUrl || 'https://api.zeptomail.in').replace(/\/$/, '');
  if (!apiKey || /\s/.test(apiKey) || apiKey.length > 2048 || !from.success || !origins.has(origin)) return { required };
  return { required, async send(email, code) {
    const response = await fetch(origin + '/v1.1/email', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Zoho-enczapikey ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: { address: from.data, name: 'RelayDesk' },
        to: [{ email_address: { address: email } }],
        subject: 'Your RelayDesk sign-in code',
        textbody: `Your RelayDesk sign-in code is ${code}. It expires in 5 minutes. If you did not request it, ignore this email.`,
        client_reference: 'relaydesk-signin-' + randomUUID(),
        track_clicks: false,
        track_opens: false,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('ZeptoMail rejected the sign-in email.');
    }
    if (!acceptedMail.safeParse(await response.json()).success) throw new Error('ZeptoMail did not confirm acceptance of the sign-in email.');
  } };
}
