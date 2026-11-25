/**
 * SidebarOrderContext
 * Fetches/persists the sidebar navigation order from the server (app_settings key: sidebar_order).
 * Any admin change is written to the DB and reflected for ALL users on next load.
 */
import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import client from '../api/client';
import { ALL_NAV } from '../data/navConfig';
import { useAuth } from './AuthContext';

/* Last order seen, kept per browser so the groups render immediately on load instead of
   flashing the ungrouped default until the request returns. The server stays the source of truth. */
const CACHE_KEY = 'sidebar_order_cache';
function readCache() {
  try {
    const v = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    return Array.isArray(v) && v.length ? v : null;
  } catch { return null; }
}
function writeCache(v) {
  try {
    if (Array.isArray(v) && v.length) localStorage.setItem(CACHE_KEY, JSON.stringify(v));
    else localStorage.removeItem(CACHE_KEY);
  } catch { /* storage unavailable — nothing to do */ }
}

const SidebarOrderContext = createContext(null);

export function SidebarOrderProvider({ children }) {
  // null  = use default order (ALL_NAV as-is)
  // array = server-persisted pageKey order
  const [order, setOrder] = useState(readCache);
  const { token } = useAuth() || {};

  /* Fetch from the server whenever there is a (new) login token — not just once on mount. The old
     mount-only fetch skipped the request when the page loaded logged-out (login page) and never
     retried after login, so the groups stayed missing until a hard reload (Ctrl+Shift+R). It also
     refetches when the tab regains focus, so an admin's change reaches open sessions. */
  const fetchOrder = useCallback(() => {
    if (!localStorage.getItem('token')) return;
    client.get('/settings/sidebar_order')
      .then(res => {
        const val = res.data?.value;
        const next = Array.isArray(val) && val.length > 0 ? val : null;
        setOrder(next);
        writeCache(next);
      })
      .catch(() => {}); // keep whatever we have (cache or default)
  }, []);

  useEffect(() => { if (token) fetchOrder(); }, [token, fetchOrder]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') fetchOrder(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [fetchOrder]);

  /** Admin: save new order to server → propagates to all users */
  const saveOrder = useCallback(async (arr) => {
    setOrder(arr);
    writeCache(arr);
    await client.put('/settings/sidebar_order', { value: arr });
  }, []);

  /** Admin: reset to factory default */
  const resetOrder = useCallback(async () => {
    setOrder(null);
    writeCache(null);
    await client.put('/settings/sidebar_order', { value: [] });
  }, []);

  return (
    <SidebarOrderContext.Provider value={{ order, saveOrder, resetOrder }}>
      {children}
    </SidebarOrderContext.Provider>
  );
}

export function useSidebarOrder() {
  return useContext(SidebarOrderContext);
}
