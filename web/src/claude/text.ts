// Words for people (Lagoon 2, DESIGN-LANGUAGE §10): no plan ids, hashes or absolute host paths in the conversation.
// Absolute paths under a place become place-relative ("library › Downloads"); plan ids become "this plan".
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { placePath } from '../util';

const PATH = /(^|[\s(“"'`])(\/(?:[^\s“”"'`)<]+\/?)+)/g;
const PLAN = /`?\bp[0-9a-f]{12}\b`?/g;

export function humanize(text: string): string {
  return text
    .replace(/\b(plan)\s+`?p[0-9a-f]{12}`?/gi, 'the $1')
    .replace(PLAN, 'this plan')
    .replace(PATH, (_m, pre: string, p: string) => pre + placePath(p.replace(/[.,;:]$/, '')) + (/[.,;:]$/.test(p) ? p.slice(-1) : ''));
}

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Claude's Markdown, tight: no paragraphs inside list items, plan ids as words, paths in code as place-relative chips
 * that reveal the item (the full path in the tooltip). */
export function renderClaude(text: string): string {
  let html = DOMPurify.sanitize(marked.parse(text.replace(/\b(plan)\s+`?p[0-9a-f]{12}`?/gi, 'the $1').replace(PLAN, 'this plan'), { async: false, gfm: true, breaks: true }) as string);
  html = html.replace(/<li>\s*<p>([\s\S]*?)<\/p>\s*/g, '<li>$1').replace(/<\/p>\s*<p>(?=[^<]*<\/li>)/g, '<br>');
  html = html.replace(/<code>(\/[^<]+)<\/code>/g, (_m, p: string) => {
    const raw = p.replace(/&amp;/g, '&');
    return `<button type="button" class="ui-obj path-link" data-path="${esc(raw)}" title="${esc(raw)}">${esc(placePath(raw))}</button>`;
  });
  return html;
}
