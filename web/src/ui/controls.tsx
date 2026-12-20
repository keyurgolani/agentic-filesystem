import { forwardRef, useId, useRef, type InputHTMLAttributes, type KeyboardEvent, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { m } from 'motion/react';
import { Icon } from '../icons';
import { snappy } from '../motion';

export interface SegOption<T extends string> {
  value: T;
  label?: ReactNode;
  icon?: string;
  /** Accessible name when the option shows only an icon. */
  aria?: string;
}

/** A segmented control (radio group). The active indicator slides (shared layout, snappy). */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  iconOnly,
  className,
}: {
  options: SegOption<T>[];
  value: T;
  onChange: (v: T) => void;
  label: string;
  iconOnly?: boolean;
  className?: string;
}) {
  const id = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent) => {
    const i = options.findIndex((o) => o.value === value);
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = (i + d + options.length) % options.length;
    onChange(options[n].value);
    refs.current[n]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className={'ui-seg' + (iconOnly ? ' ic-only' : '') + (className ? ' ' + className : '')} onKeyDown={onKey}>
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={o.aria}
            title={o.aria}
            tabIndex={on ? 0 : -1}
            className={on ? 'on' : undefined}
            onClick={() => onChange(o.value)}
          >
            {on && <m.span layoutId={`seg-${id}`} className="ui-seg-ind" transition={snappy} />}
            {o.icon && <Icon name={o.icon} size={15} />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export interface TabDef<T extends string> {
  value: T;
  label: ReactNode;
  count?: number | string;
}

/** Tabs (role=tablist); the active background slides between tabs. Panels use id `${idBase}-panel-${value}`. */
export function Tabs<T extends string>({ tabs, value, onChange, label, idBase }: { tabs: TabDef<T>[]; value: T; onChange: (v: T) => void; label: string; idBase: string }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.value === value);
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const n = (i + d + tabs.length) % tabs.length;
    onChange(tabs[n].value);
    refs.current[n]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className="ui-tabs" onKeyDown={onKey}>
      {tabs.map((t, i) => {
        const on = t.value === value;
        return (
          <button
            key={t.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${t.value}`}
            aria-selected={on}
            aria-controls={`${idBase}-panel-${t.value}`}
            tabIndex={on ? 0 : -1}
            className={'ui-tab' + (on ? ' on' : '')}
            onClick={() => onChange(t.value)}
          >
            {on && <m.span layoutId={`tab-${idBase}`} className="ui-tab-bg" transition={snappy} />}
            <span>
              {t.label}
              {t.count != null && t.count !== '' && <span className="c">{t.count}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

type BoxProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> & { checked: boolean; onChange: (v: boolean) => void; label?: ReactNode; hint?: ReactNode };

/** A switch (role=switch). With a label, the whole row is clickable. */
export function Switch({ checked, onChange, label, hint, className, ...rest }: BoxProps) {
  const input = <input type="checkbox" role="switch" className={'ui-switch' + (className ? ' ' + className : '')} checked={checked} onChange={(e) => onChange(e.target.checked)} {...rest} />;
  // A bare switch sits in a label too: on a phone the label is the 44 px target around it.
  if (!label) return <label className="ui-switch-hit">{input}</label>;
  return (
    <label className="ui-field-row">
      <span style={{ flex: 1, minWidth: 0 }}>
        <span className="t">{label}</span>
        {hint && <span className="h" style={{ display: 'block' }}>{hint}</span>}
      </span>
      {input}
    </label>
  );
}

export function Checkbox({ checked, onChange, label, hint, className, ...rest }: BoxProps) {
  const input = <input type="checkbox" className={'ui-check' + (className ? ' ' + className : '')} checked={checked} onChange={(e) => onChange(e.target.checked)} {...rest} />;
  if (!label) return input;
  return (
    <label className="ui-field-row">
      {input}
      <span>
        <span className="t">{label}</span>
        {hint && <span className="h" style={{ display: 'block' }}>{hint}</span>}
      </span>
    </label>
  );
}

export function Radio({ checked, onChange, label, hint, name, ...rest }: BoxProps & { name: string }) {
  return (
    <label className="ui-field-row">
      <input type="radio" name={name} className="ui-radio" checked={checked} onChange={(e) => e.target.checked && onChange(true)} {...rest} />
      {label && (
        <span>
          <span className="t">{label}</span>
          {hint && <span className="h" style={{ display: 'block' }}>{hint}</span>}
        </span>
      )}
    </label>
  );
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  icon?: string;
  trailing?: ReactNode;
  size_?: 'md' | 'lg';
  wrapClass?: string;
}

/** A text field with the --field edge and an accent focus ring. */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ icon, trailing, size_ = 'md', wrapClass, ...rest }, ref) {
  return (
    <span className={'ui-input' + (size_ === 'lg' ? ' lg' : '') + (wrapClass ? ' ' + wrapClass : '')}>
      {icon && <Icon name={icon} size={size_ === 'lg' ? 17 : 15} />}
      <input ref={ref} {...rest} />
      {trailing}
    </span>
  );
});

export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea(props, ref) {
  return (
    <span className="ui-input area">
      <textarea ref={ref} {...props} />
    </span>
  );
});
