import React, { useEffect, useId, useMemo, useRef, useState } from 'react';

export type MenuSelectItem = { id: string; label: string; detail?: string };

/**
 * A labelled dropdown showing the current choice (ARIA select-only combobox with a listbox). Keyboard: arrows, Home,
 * End, Enter or Space to choose, Escape to close; focus returns to the button. A click outside closes it. Long labels
 * are cut with an ellipsis and stay available in full (title and accessible name). With `search`, a search box filters
 * the options and the list scrolls.
 */
export function MenuSelect({ label, items, selected, onSelect, search = false, searchLabel, disabled = false, className = '' }: {
  label: string; items: MenuSelectItem[]; selected: string; onSelect: (id: string) => void; search?: boolean; searchLabel?: string; disabled?: boolean; className?: string;
}) {
  const uid = useId(); const labelId = `${uid}-label`; const listId = `${uid}-list`;
  const [open, setOpen] = useState(false); const [query, setQuery] = useState(''); const [active, setActive] = useState(selected);
  const root = useRef<HTMLDivElement>(null); const button = useRef<HTMLButtonElement>(null); const searchBox = useRef<HTMLInputElement>(null);
  const current = items.find((item) => item.id === selected) ?? items[0];
  const shown = useMemo(() => { const q = query.trim().toLowerCase(); return q ? items.filter((item) => item.label.toLowerCase().includes(q)) : items; }, [items, query]);
  const optionId = (id: string) => `${uid}-option-${items.findIndex((item) => item.id === id)}`;
  const activeShown = shown.some((item) => item.id === active) ? active : shown[0]?.id;

  function show() { setActive(current?.id ?? ''); setQuery(''); setOpen(true); }
  function close(returnFocus = true) { setOpen(false); setQuery(''); if (returnFocus) button.current?.focus(); }
  function choose(id: string) { onSelect(id); close(); }

  useEffect(() => { if (open && search) searchBox.current?.focus(); }, [open, search]);
  useEffect(() => { if (open && activeShown) document.getElementById(optionId(activeShown))?.scrollIntoView?.({ block: 'nearest' }); });
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node)) close(false); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);

  function onKeyDown(event: React.KeyboardEvent, fromSearch: boolean) {
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) { event.preventDefault(); show(); }
      return;
    }
    const index = shown.findIndex((item) => item.id === activeShown);
    const go = (next: number) => { event.preventDefault(); const item = shown[Math.max(0, Math.min(shown.length - 1, next))]; if (item) setActive(item.id); };
    if (event.key === 'ArrowDown') go(index + 1);
    else if (event.key === 'ArrowUp') go(index - 1);
    else if (event.key === 'Home' && !fromSearch) go(0);
    else if (event.key === 'End' && !fromSearch) go(shown.length - 1);
    else if (event.key === 'Enter' || (event.key === ' ' && !fromSearch)) { event.preventDefault(); if (activeShown) choose(activeShown); }
    else if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'Tab') close(false);
  }

  const descendant = open && activeShown ? optionId(activeShown) : undefined;
  return <div className={`ui-menu-select ${className}`.trim()} ref={root}>
    <span className="ui-menu-select__label" id={labelId}>{label}</span>
    <button ref={button} type="button" className="ui-menu-select__button" role="combobox" aria-labelledby={labelId} aria-haspopup="listbox" aria-expanded={open}
      aria-controls={open ? listId : undefined} aria-activedescendant={search ? undefined : descendant} title={current?.label} disabled={disabled}
      onClick={() => (open ? close() : show())} onKeyDown={(event) => onKeyDown(event, false)}>
      <span className="ui-menu-select__value">{current?.label}</span>
      <svg className="ui-menu-select__chevron" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
    </button>
    {open && <div className="ui-menu-select__popup">
      {search && <input ref={searchBox} className="ui-input ui-menu-select__search" type="search" role="combobox" aria-label={searchLabel ?? `Search ${label.toLowerCase()}`}
        aria-controls={listId} aria-expanded="true" aria-autocomplete="list" aria-activedescendant={descendant} placeholder="Search"
        value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => onKeyDown(event, true)} />}
      <ul id={listId} role="listbox" aria-labelledby={labelId} className={`ui-menu-select__list${search ? ' ui-menu-select__list--scroll' : ''}`}>
        {shown.map((item) => <li key={item.id} id={optionId(item.id)} role="option" aria-selected={item.id === selected} data-active={item.id === activeShown ? 'true' : undefined}
          title={item.label} onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(item.id)} onClick={() => choose(item.id)}>
          <span className="ui-menu-select__name">{item.label}</span>
          {item.detail && <span className="ui-menu-select__detail">{item.detail}</span>}
          <span className="ui-menu-select__check" aria-hidden="true">{item.id === selected ? '✓' : ''}</span>
        </li>)}
        {shown.length === 0 && <li className="ui-menu-select__empty" role="presentation">No matches</li>}
      </ul>
    </div>}
  </div>;
}
