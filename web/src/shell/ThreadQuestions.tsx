// Claude's questions in the conversation (PRODUCT.md §7, WP-Q1): a question Claude asks with `afs ask` about a
// conversation shows inside that conversation in the chat drawer, with its options, Not sure and Skip; the answer
// goes back to Claude as a message (the worker delivers it). The new design has no global question stack.
import { useEffect, useState } from 'react';
import { Button, ByClaude } from '../ui';
import { anyEvents, toast } from '../store';

interface Q {
  id: number;
  prompt: string;
  why?: string | null;
  type: 'single' | 'multi' | 'yesno' | 'text' | 'name';
  options: { value: unknown; label: string }[];
  thread_id: number | null;
  source: string;
  organizer: string;
}

export function ThreadQuestions({ threadId }: { threadId: number | null }) {
  const [qs, setQs] = useState<Q[]>([]);
  const [text, setText] = useState('');
  useEffect(() => {
    let live = true;
    const load = () =>
      fetch('/api/questions?organizer=claude&limit=20')
        .then((r) => (r.ok ? r.json() : { questions: [] }))
        .then((d) => live && setQs((d.questions ?? []).filter((q: Q) => q.source === 'agent' && (threadId == null ? q.organizer === 'claude' : q.thread_id === threadId))))
        .catch(() => {});
    void load();
    const on = (name: string) => {
      if (name === 'questions' || name === 'message') void load();
    };
    anyEvents.add(on);
    return () => {
      live = false;
      anyEvents.delete(on);
    };
  }, [threadId]);
  if (!qs.length) return null;
  const send = async (q: Q, verb: 'answer' | 'skip' | 'unsure', value?: unknown) => {
    const r = await fetch(`/api/questions/${q.id}/${verb}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(verb === 'answer' ? { value } : {}) });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      toast('Couldn’t send the answer', { tone: 'warn', detail: d.error ?? `HTTP ${r.status}` });
      return;
    }
    setQs((x) => x.filter((y) => y.id !== q.id));
    setText('');
  };
  const q = qs[0];
  return (
    <section className="v2-tq" aria-label="Claude asks">
      <ByClaude>Claude asks{qs.length > 1 ? ` (1 of ${qs.length})` : ''}</ByClaude>
      <p className="p">{q.prompt}</p>
      {q.why && <p className="w">{q.why}</p>}
      {q.type === 'text' || q.type === 'name' ? (
        <form className="row" onSubmit={(e) => (e.preventDefault(), text.trim() && void send(q, 'answer', text.trim()))}>
          <input className="ui-input" value={text} onChange={(e) => setText(e.target.value)} aria-label="Your answer" />
          <Button type="submit" size="sm" variant="primary" disabled={!text.trim()}>
            Send
          </Button>
        </form>
      ) : (
        <div className="opts">
          {q.options.map((o) => (
            <Button key={String(o.label)} size="sm" onClick={() => void send(q, 'answer', q.type === 'multi' ? [o.value] : o.value)}>
              {o.label}
            </Button>
          ))}
        </div>
      )}
      <div className="foot">
        <button type="button" className="lnk" onClick={() => void send(q, 'unsure')}>
          Not sure
        </button>
        <button type="button" className="lnk" onClick={() => void send(q, 'skip')}>
          Skip
        </button>
      </div>
    </section>
  );
}
