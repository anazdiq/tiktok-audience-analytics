const tables = {
  chatsTableBody: { keys: ['at','name','uniqueId','text','isQuestion','frequency'], key: 'frequency', load: 'chats' },
  likersTableBody: { keys: [null,'name','uniqueId','likeTotal','likeEvents','chatCount','coinTotal','segment','lastAt'], key: 'likeEvents', load: 'likes' },
  giftersTableBody: { keys: [null,'name','coinTotal','giftQty','giftEvents','lastAt'], key: 'giftEvents', load: 'gifts' },
  giftCatalogBody: { keys: ['giftName','txCount','maxCoinsEach','totalQty','uniqueSenders','totalCoins'], key: 'maxCoinsEach', load: 'gifts' },
  giftLogsBody: { keys: ['at','name','uniqueId','giftName','count','coinsEach','totalCoins','frequency'], key: 'totalCoins', load: 'gifts' },
  viewersTableBody: { keys: ['name','segment','isReturning','totalSessionsAll','totalInteractions','chatCount','likeTotal','giftQty','coinTotal','lastAt'], key: 'totalInteractions', load: 'viewers' },
};
const textKeys = new Set(['name','uniqueId','text','segment','giftName']);
export function reviewSort(id) {
  const t = tables[id];
  return { sort: t.key, direction: t.direction || 'desc' };
}
export function setupReviewSorting(loaders, onError) {
  for (const [id, t] of Object.entries(tables)) {
    const headers = document.getElementById(id).closest('table').querySelectorAll('thead th');
    const labels = Array.from(headers, h => h.textContent);
    const update = () => headers.forEach((h, i) => {
      if (!t.keys[i]) return;
      const active = t.keys[i] === t.key;
      const asc = t.direction === 'asc';
      h.setAttribute('aria-sort', active ? (asc ? 'ascending' : 'descending') : 'none');
      h.querySelector('button').textContent = labels[i] + (active ? (asc ? ' ↑' : ' ↓') : '');
    });
    headers.forEach((h, i) => {
      const key = t.keys[i];
      if (!key) return;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sort-heading';
      b.addEventListener('click', () => {
        t.direction = t.key === key ? (t.direction === 'asc' ? 'desc' : 'asc') : (textKeys.has(key) ? 'asc' : 'desc');
        t.key = key;
        update();
        if (id === 'giftLogsBody') document.dispatchEvent(new Event('gift-log-sort'));
        loaders[t.load]().catch(onError);
      });
      h.replaceChildren(b);
    });
    update();
  }
}
