import { cloneElement, isValidElement, useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react';
import { Check, ChevronDown, CircleAlert, LoaderCircle, Plus, Search, X } from 'lucide-react';
import type { Contact } from './model';
import { contactAddress } from './model';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>): Promise<T> {
  const response = await fetch('/api' + path, {
    method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(data.error || 'The request could not be completed.', response.status);
  return data as T;
}
export const base = (id: string) => '/projects/' + id;
export function readAttachment(file: File): Promise<{ name: string; mime: string; contents: string }> {
  if (!file.size || file.size > 5 * 1024 * 1024) return Promise.reject(new Error('Choose an attachment up to 5 MB.'));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, mime: file.type, contents: String(reader.result).split(',', 2)[1] || '' });
    reader.onerror = () => reject(new Error('Could not read the attachment.'));
    reader.readAsDataURL(file);
  });
}
export const fullTime = (date: string) => new Date(date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
export function shortTime(date?: string) {
  if (!date) return '—';
  const value = new Date(date);
  return value.toDateString() === new Date().toDateString()
    ? value.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : value.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
export function Button({ children, className = '', tone = 'secondary', type = 'button', ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'primary' | 'secondary' | 'ghost' | 'danger' }) {
  return <button type={type} className={`button button-${tone} ${className}`} {...props}>{children}</button>;
}
export function IconButton({ children, label, className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return <button type="button" className={`icon-button ${className}`} {...props} aria-label={label} title={label}>{children}</button>;
}
export function PageTitle({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return <div className="page-title"><div><h1>{title}</h1>{description && <p>{description}</p>}</div>{action && <div className="page-actions">{action}</div>}</div>;
}
export function Modal({ title, children, onClose, wide = false }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const label = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={`modal ${wide ? 'modal-wide' : ''}`} aria-labelledby={label}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) { const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose(); } }}>
    <div className="modal-head"><h2 id={label}>{title}</h2><IconButton label="Close" onClick={onClose}><X size={20} /></IconButton></div>
    {children}
  </dialog>;
}
export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  const id = useId();
  const control = isValidElement(children)
    ? cloneElement(children as ReactElement<{ id: string; 'aria-describedby'?: string }>, { id, 'aria-describedby': hint ? id + '-hint' : undefined })
    : children;
  return <div className="field"><label htmlFor={id}>{label}</label>{control}{hint && <small id={id + '-hint'}>{hint}</small>}</div>;
}
export function Select({ children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <div className="select-wrap"><select {...props}>{children}</select><ChevronDown size={15} /></div>;
}
export function FormActions({ onCancel, loading, label }: { onCancel?: () => void; loading?: boolean; label: string }) {
  return <div className="form-actions">{onCancel && <Button onClick={onCancel}>Cancel</Button>}
    <Button tone="primary" type="submit" disabled={loading}>{loading && <LoaderCircle className="spin" size={16} />}{label}</Button></div>;
}
export function Empty({ icon, title, text, action }: { icon: ReactNode; title: string; text: string; action?: ReactNode }) {
  return <div className="empty"><div className="empty-icon">{icon}</div><h3>{title}</h3><p>{text}</p>{action}</div>;
}
export function ErrorText({ error }: { error: string }) {
  return error ? <div className="feedback error" role="alert"><CircleAlert size={17} />{error}</div> : null;
}
export function Pill({ text, tone = '', dot = false }: { text: string; tone?: string; dot?: boolean }) {
  return <span className={`pill ${tone ? 'pill-' + tone : ''}`}>{dot && <i />}{text}</span>;
}
const palettes = ['violet', 'blue', 'rose', 'amber', 'green', 'indigo'];
export function Avatar({ name, size = 'normal', index }: { name: string; size?: 'normal' | 'small' | 'large'; index?: number }) {
  const colors = [...name].reduce((value, letter) => value + letter.charCodeAt(0), 0);
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase() || '?';
  return <span aria-hidden className={`avatar avatar-${palettes[(index ?? colors) % palettes.length]} avatar-${size}`}>{initials}</span>;
}
export function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (value: string) => void; placeholder: string }) {
  return <div className="search"><Search size={17} /><input aria-label={placeholder} placeholder={placeholder} value={value} onChange={event => onChange(event.target.value)} />
    {value && <IconButton label="Clear search" onClick={() => onChange('')}><X size={15} /></IconButton>}</div>;
}
export function ContactLine({ contact, index }: { contact: Contact; index?: number }) {
  return <div className="contact-line"><Avatar name={contact.name} index={index} /><div className="ellipsis"><strong>{contact.name}</strong><span>{contactAddress(contact)}</span></div></div>;
}
export function StatusPill({ status }: { status: string }) {
  const tone = /^(approved|completed|delivered|read|success|active|verified)$/i.test(status) ? 'green'
    : /^(failed|rejected|error|needs attention)$/i.test(status) ? 'rose'
    : /^(scheduled|queued|sending|pending|warning|uncertain)$/i.test(status) ? 'amber'
    : /^(draft|paused|cancelled)$/i.test(status) ? 'gray' : 'violet';
  return <Pill text={status.replaceAll('_', ' ').toLowerCase().replace(/^./, letter => letter.toUpperCase())} tone={tone} dot />;
}
export function NewButton({ text, onClick }: { text: string; onClick: () => void }) {
  return <Button tone="primary" onClick={onClick}><Plus size={17} />{text}</Button>;
}
export const SuccessMark = () => <Check size={17} />;
