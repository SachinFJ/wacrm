import { useEffect, useRef, useState } from 'react';
import {
  ArrowDownLeft, ArrowRight, ArrowUpRight, Bot, CalendarDays, Cable, CircleCheck, Clock3, FileText,
  LayoutGrid, MessageCircle, MessageSquareText, Send, Zap,
} from 'lucide-react';
import type { AnalystDay, ProjectData } from './model';
import { Avatar, Button, Empty, fullTime, PageTitle, Pill, Select, shortTime } from './ui';

const number = new Intl.NumberFormat('en-IN');
const dayLabel = (date: string, long = false) => new Date(`${date}T12:00:00Z`)
  .toLocaleDateString('en', { timeZone: 'UTC', ...(long ? { month: 'short', day: 'numeric' } : { weekday: 'short' }) });

function TrafficChart({ series }: { series: AnalystDay[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [x, setX] = useState<number | null>(null);
  const [width, setWidth] = useState(0);
  const height = 192;
  const inset = { left: 38, right: 12, top: 13, bottom: 29 };
  const count = Math.max(1, series.length - 1);
  const max = Math.max(4, ...series.flatMap(day => [day.sent, day.received]));
  const order = 10 ** Math.floor(Math.log10(max / 4));
  const step = Math.ceil(max / 4 / order) * order;
  const ceiling = step * 4;
  useEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  const plotWidth = Math.max(1, width - inset.left - inset.right);
  const plotHeight = height - inset.top - inset.bottom;
  const selected = x === null ? null : Math.max(0, Math.min(series.length - 1, Math.round((x - inset.left) / plotWidth * count)));
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || width <= 0) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.ceil(width * scale);
    canvas.height = height * scale;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(scale, scale);
    ctx.font = '11px "DM Sans", sans-serif';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#647491';
    ctx.strokeStyle = '#e8eef8';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let index = 0; index <= 4; index++) {
      const y = inset.top + plotHeight * index / 4;
      ctx.beginPath();
      ctx.moveTo(inset.left, y);
      ctx.lineTo(width - inset.right, y);
      ctx.stroke();
      ctx.fillText(String(ceiling - index * step), inset.left - 10, y);
    }
    const coords = (value: number, index: number) => ({
      x: inset.left + plotWidth * index / count, y: inset.top + (1 - value / ceiling) * plotHeight,
    });
    const colors = { sent: '#0047F7', received: '#FA4802' } as const;
    for (const metric of ['sent', 'received'] as const) {
      const points = series.map((day, index) => coords(day[metric], index));
      if (!points.length) continue;
      const trace = () => {
        ctx.beginPath();
        ctx.moveTo(points[0].x, points[0].y);
        points.slice(1).forEach((point, index) => {
          const previous = points[index];
          const mid = (previous.x + point.x) / 2;
          ctx.bezierCurveTo(mid, previous.y, mid, point.y, point.x, point.y);
        });
      };
      if (metric === 'sent') {
        trace();
        const last = points.at(-1)!;
        ctx.lineTo(last.x, inset.top + plotHeight);
        ctx.lineTo(points[0].x, inset.top + plotHeight);
        ctx.closePath();
        const background = ctx.createLinearGradient(0, inset.top, 0, inset.top + plotHeight);
        background.addColorStop(0, '#0047f725');
        background.addColorStop(1, '#0047f704');
        ctx.fillStyle = background;
        ctx.fill();
      }
      trace();
      ctx.strokeStyle = colors[metric];
      ctx.lineWidth = 2.6;
      ctx.stroke();
      if (selected !== null && points[selected]) {
        const point = points[selected];
        ctx.beginPath();
        ctx.arc(point.x, point.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#fff';
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.fillStyle = '#647491';
    ctx.textAlign = 'center';
    const every = series.length > 7 ? (width < 500 ? 7 : 5) : (width < 360 ? 2 : 1);
    series.forEach((day, index) => {
      if (index % every !== 0 && index !== series.length - 1) return;
      if (index === series.length - 1 && index % every > 0 && index % every < every / 2) return;
      ctx.fillText(dayLabel(day.date, series.length > 7), coords(0, index).x, height - 10);
    });
  }, [width, series, selected, ceiling, count, plotHeight, plotWidth, step]);
  const day = selected === null ? undefined : series[selected];
  return <div ref={host} className="chart-area" onPointerMove={event => setX(event.clientX - event.currentTarget.getBoundingClientRect().left)} onPointerLeave={() => setX(null)}>
    <canvas ref={ref} aria-label={series.map(item => `${item.date}, ${item.sent} sent and ${item.received} received`).join('; ')} role="img" />
    {day && <div className="chart-tooltip" style={{ left: Math.max(3, Math.min(width - 150, x || 0)) }}>
      <b>{dayLabel(day.date, true)}</b><span>{day.sent} sent · {day.received} received</span>
    </div>}
  </div>;
}

export type Navigate = (page: string, contact?: string, create?: boolean) => void;
export function Dashboard({ data, navigate, days, setDays }: { data: ProjectData; navigate: Navigate; days: number; setDays: (days: number) => void }) {
  const { project, stats, series, queue } = data;
  const contacts = data.contacts.filter(item => item.lastMessage).sort((one, two) => (two.lastMessage || '').localeCompare(one.lastMessage || '')).slice(0, 4);
  const unread = data.contacts.reduce((sum, contact) => sum + (contact.archived ? 0 : contact.unread), 0);
  const late = queue.mode === 'cron' && (!queue.lastRunAt || Date.now() - Date.parse(queue.lastRunAt) > 150_000);
  const isDemo = project.mode === 'demo';
  const resolved = stats.delivered + stats.failed;
  const rate = resolved ? Math.round(100 * stats.delivered / resolved) + '%' : '—';
  const metrics = [
    { label: 'Messages sent', value: number.format(stats.sent), detail: 'Outbound messages', icon: Send, color: 'violet' },
    { label: 'Messages received', value: number.format(stats.received), detail: unread ? `${unread} unread in inbox` : 'No unread messages', icon: ArrowDownLeft, color: 'green' },
    { label: 'Delivery rate', value: rate, detail: `${number.format(stats.delivered)} delivered · ${number.format(stats.failed)} failed`, icon: CircleCheck, color: 'blue' },
    { label: 'Contacts', value: number.format(stats.contacts), detail: `${data.contacts.filter(contact => contact.optedIn).length} opted in to campaigns`, icon: LayoutGrid, color: 'amber' },
  ];
  return <>
    <PageTitle title="Overview" description="Here’s what’s happening in your WhatsApp workspace."
      action={<div className="date-select"><CalendarDays size={16} /><Select aria-label="Activity date range" value={days} onChange={event => setDays(Number(event.target.value))}>
        <option value={7}>Last 7 days</option><option value={30}>Last 30 days</option></Select></div>} />
    <section className="hero">
      <div className="hero-orbit hero-orbit1" /><div className="hero-orbit hero-orbit2" /><div className="hero-orbit hero-orbit3" />
      <div className="hero-art" aria-hidden="true">
        <div className="art-chat"><MessageCircle size={56} strokeWidth={1.5} /><div className="art-dots"><i /><i /><i /></div></div>
        <div className="art-token art-token-send"><Send size={22} strokeWidth={1.9} /></div>
        <div className="art-token art-token-check"><CircleCheck size={22} strokeWidth={1.8} /></div>
        <i className="spark spark-one" /><i className="spark spark-two" /><i className="spark spark-three" /><i className="spark spark-four" />
      </div>
      <div className="hero-content">
        <div className="hero-label"><i /> ACTIVE PROJECT</div>
        <h2>{project.name}</h2>
        <p>{project.description || 'Manage conversations, campaigns, and automations for this project.'}</p>
        <Button tone="primary" onClick={() => navigate('inbox')}>Open inbox <ArrowRight size={16} /></Button>
      </div>
    </section>
    <div className="metric-grid">
      {metrics.map(({ label, value, detail, icon: Icon, color }) => <article className="metric card" key={label}>
        <div className={`metric-icon tile-${color}`}><Icon size={19} strokeWidth={1.9} /></div>
        <div className="metric-label">{label}</div>
        <div className="metric-value">{value}</div>
        <div className="metric-detail">{detail}</div>
      </article>)}
    </div>
    <div className="overview-grid">
      <section className="card activity-card">
        <header className="card-head"><div><h3>Message activity</h3><p>Sent and received messages over time</p></div>
          <div className="legend"><span><i className="legend-sent" />Sent</span><span><i className="legend-received" />Received</span></div></header>
        <TrafficChart series={series} />
      </section>
      <section className="card shortcuts-card">
        <header className="card-head"><div><h3>Quick actions</h3><p>Jump to a common task</p></div><div className="quick-zap"><Zap size={17} /></div></header>
        <button className="quick" onClick={() => navigate('campaigns', undefined, true)}><span className="quick-icon tile-violet"><Send size={17} /></span>
          <span><strong>Create a campaign</strong><small>Send to an opted-in audience</small></span><ArrowUpRight size={16} /></button>
        <button className="quick" onClick={() => navigate('templates')}><span className="quick-icon tile-blue"><FileText size={17} /></span>
          <span><strong>Manage templates</strong><small>View your WhatsApp templates</small></span><ArrowUpRight size={16} /></button>
        <button className="quick" onClick={() => navigate('bots', undefined, true)}><span className="quick-icon tile-green"><Bot size={18} /></span>
          <span><strong>Build a bot</strong><small>Automate everyday replies</small></span><ArrowUpRight size={16} /></button>
      </section>
    </div>
    <div className="overview-grid lower-grid">
      <section className="card recent-card">
        <header className="card-head"><div><h3>Recent conversations</h3><p>The latest activity in your inbox</p></div>
          <Button tone="ghost" onClick={() => navigate('inbox')}>View inbox <ArrowRight size={15} /></Button></header>
        {contacts.length ? contacts.map((item, index) => <button className="recent-row" key={item.id} onClick={() => navigate('inbox', item.id)}>
          <Avatar name={item.name} index={index} /><span className="ellipsis"><strong>{item.name}</strong><small>{item.lastText}</small></span>
          <span className="row-time">{shortTime(item.lastMessage)}{item.unread > 0 && <i />}</span></button>)
          : <Empty icon={<MessageSquareText size={22} />} title="No conversations yet" text="They'll appear when you start sending or receiving messages." />}
      </section>
      <section className="card connection-card">
        <header className="card-head"><div><h3>WhatsApp connection</h3><p>Messaging status for this project</p></div><Cable size={19} /></header>
        <div className="connection-status"><span className="quick-icon tile-green"><MessageCircle size={19} /></span><div><strong>WhatsApp Cloud API</strong>
          <small>{isDemo ? 'Preview messages are simulated' : project.connected ? 'Connected to your project' : 'Connect your business number'}</small></div>
          <Pill text={isDemo ? 'Demo' : project.connected ? 'Connected' : 'Not verified'} tone={project.connected || isDemo ? 'green' : 'gray'} dot /></div>
        <dl className="queue-health">
          <div><dt>Queue</dt><dd>{queue.pending} pending · {queue.due} due</dd></div>
          {queue.mode === 'cron' && <div><dt>Last scheduler run</dt><dd>
            {queue.lastRunAt ? fullTime(queue.lastRunAt) : 'Waiting for first run'} {late && <Pill text="Check scheduler" tone="amber" />}
          </dd></div>}
          {queue.oldestDueAt && <div><dt>Oldest due</dt><dd>{fullTime(queue.oldestDueAt)}</dd></div>}
          {!isDemo && <div><dt>Last Meta webhook</dt><dd>{queue.lastWebhookAt ? fullTime(queue.lastWebhookAt) : 'Waiting for an event'}</dd></div>}
        </dl>
        <div className="connection-foot"><span><Clock3 size={13} /> Project settings</span><button type="button" onClick={() => navigate('settings')}>View setup <ArrowRight size={14} /></button></div>
      </section>
    </div>
  </>;
}
