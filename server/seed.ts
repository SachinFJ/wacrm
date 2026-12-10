import type { Campaign, Flow, Message, Template } from '../src/model';
import { addContact, all, createProject, demo, log, now, projects, put, transaction, uid } from './store';

export function seedPreview() {
  if (!demo || projects().length) return;
  const project = createProject('Store Operations', 'Customer conversations, order notifications, and store automations.');
  transaction(() => {
    const people = [
      ['Ananya Sharma', '919000001101', 'Hi! Can I get an update on order #1042?', 'Orders'],
      ['Rahul Mehta', '919000001102', 'Thanks, I received the package today!', 'Returning'],
      ['Priya Verma', '919000001103', 'Is the weekend collection still available?', 'New lead'],
      ['Vikram Patel', '919000001104', 'I need to change my delivery address.', 'Orders'],
      ['Neha Kapoor', '919000001105', 'Can you share the invoice with me?', 'Returning'],
      ['Ishaan Gupta', '919000001106', 'Perfect, thank you for the quick reply.', 'Returning'],
      ['Aisha Khan', '919000001107', 'I am interested in the medium size.', 'New lead'],
      ['Arjun Rao', '919000001108', 'When should I expect my refund?', 'Orders'],
    ].map(([name, phone, message, tag], index) => ({
      ...addContact(project.id, phone, name, { optedIn: index !== 6, tags: [tag] }), message,
    }));
    const baseline = new Date();
    baseline.setUTCHours(0, 0, 0, 0);
    const outbound = [64, 85, 71, 111, 97, 138, 106];
    const inbound = [32, 49, 43, 63, 52, 74, 60];
    for (let day = 0; day < 7; day++) {
      const date = baseline.getTime() - (6 - day) * 86400_000;
      const count = outbound[day] + inbound[day];
      for (let index = 0; index < count; index++) {
        const contact = people[index % people.length];
        const received = index >= outbound[day];
        const time = new Date(date + Math.min(index * 120000, Date.now() - date)).toISOString();
        put<Message>(project.id, 'message', {
          id: uid(), contactId: contact.id, time, direction: received ? 'inbound' : 'outbound', source: 'inbox',
          status: received ? 'received' : index % 29 === 0 ? 'failed' : index % 3 === 0 ? 'delivered' : 'read',
          text: received ? 'Thank you for the update.' : 'Happy to help. Let us know if you need anything else.',
        }, time);
      }
    }
    people.forEach(({ message, ...person }, index) => {
      const time = new Date(Date.now() - (index + 1) * 6 * 60_000).toISOString();
      const outboundTime = new Date(Date.parse(time) - 11 * 60_000).toISOString();
      put<Message>(project.id, 'message', {
        id: uid(), contactId: person.id, time: outboundTime, direction: 'outbound', source: 'inbox', status: 'read',
        text: `Hi ${person.name.split(' ')[0]}! Thanks for reaching out. How can we help?`,
      }, outboundTime);
      put<Message>(project.id, 'message', {
        id: uid(), contactId: person.id, time, direction: 'inbound', source: 'inbox', status: 'received', text: message,
      }, time);
      put(project.id, 'contact', { ...person, unread: index < 3 ? 1 : 0, lastInbound: time, lastMessage: time, lastText: message });
    });
    const template = all<Template>(project.id, 'template').find(item => item.name === 'weekend_collection')!;
    const campaign = put<Campaign>(project.id, 'campaign', {
      id: uid(), name: 'Weekend collection', templateId: template.id, templateName: template.name,
      audience: 'Opted-in contacts', scheduledAt: new Date(Date.now() - 86400_000).toISOString(), createdAt: now(), total: 7,
    });
    for (const person of people.filter(person => person.optedIn)) {
      put<Message>(project.id, 'message', {
        id: uid(), campaignId: campaign.id, contactId: person.id, time: campaign.scheduledAt, direction: 'outbound',
        source: 'campaign', status: 'delivered', text: 'Our new weekend collection is now available.',
      }, campaign.scheduledAt);
    }
    const steps: Flow['steps'] = [
      { id: uid(), type: 'reply', value: 'Hi {{name}}! Please share your order number so we can check it for you.' },
      { id: uid(), type: 'handoff', value: '' },
    ];
    put<Flow>(project.id, 'flow', {
      id: uid(), name: 'Order status assistant', keyword: 'order', steps, enabled: true, published: { keyword: 'order', steps },
    });
    log(project.id, 'Bot published', 'Order status assistant', 'success');
    log(project.id, 'Campaign completed', 'Weekend collection · 7 messages', 'success');
    log(project.id, 'Demo data loaded', 'Sample messages and activity are ready.');
  });
}
