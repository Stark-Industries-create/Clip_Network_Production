/** Keep only two timestamps in this browser. First visit after three days can land on any app page. */
export function returnVisit(userId: string, workspaceId: string, now = Date.now()) {
  const key = `cn.visit.${userId}.${workspaceId}`;
  try {
    const previous = Number(localStorage.getItem(key));
    if (previous > 0 && now - previous >= 3 * 86400000) sessionStorage.setItem(key, String(previous));
    else if (previous && now - previous >= 30 * 60000) sessionStorage.removeItem(key);
    localStorage.setItem(key, String(now));
    const since = Number(sessionStorage.getItem(key)) || 0;
    return { since, acknowledge: () => {
      if (sessionStorage.getItem(key) === String(since)) sessionStorage.removeItem(key);
    } };
  } catch { return { since: 0, acknowledge: () => {} }; }
}
