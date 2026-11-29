type Origin = 'workbench' | 'overview';

export function withReturnContext(href: string, origin: Origin): string {
  const [pathname, query] = href.split('?');
  const search = new URLSearchParams(query);
  search.set('return', origin);
  return pathname + '?' + search;
}

export function returnContext(pathname: string, query: string) {
  if (!/^\/(?:sessions\/[^/]+\/[^/]+|runs\/[^/]+|thaliris\/[^/]+|identities)$/.test(pathname)) return undefined;
  const origin = new URLSearchParams(query).get('return');
  if (origin === 'workbench') return { origin, href: '/workbench', label: '← 返回工作台' } as const;
  if (origin === 'overview') return { origin, href: '/', label: '← 返回总览' } as const;
}
