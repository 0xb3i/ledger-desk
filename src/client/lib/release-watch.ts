import { useEffect } from 'react';
import { toast } from 'sonner';

/*
 * 安装新版后，浏览器里早已打开的页面仍在运行旧代码（单页应用不会自己重新加载）。
 * 这里定期并在切回页面时读取最新的入口页，比对带内容哈希的入口脚本；
 * 发现新版本就自动刷新。正在编辑（有抽屉或对话框打开）时先等关闭，避免丢失填写内容。
 */
const CHECK_INTERVAL_MS = 60_000, IDLE_POLL_MS = 1_500;
const ENTRY = /<script\b[^>]*\btype="module"[^>]*\bsrc="(\/assets\/index-[^"]+\.js)"/;

function loadedEntry(): string | null {
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]');
  return script ? new URL(script.src).pathname : null;
}

export function useReleaseWatch(): void {
  useEffect(() => {
    const loaded = loadedEntry();
    if (!loaded) return; // 开发服务直接加载源码，没有入口哈希可比
    let checking = false, waiting: number | undefined;
    const editing = () => Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]'));
    const reloadWhenIdle = () => {
      if (!editing()) return window.location.reload();
      if (waiting !== undefined) return;
      toast('轻记已更新，关闭当前窗口后自动刷新', { id: 'release-update', duration: Infinity, action: { label: '立即刷新', onClick: () => window.location.reload() } });
      waiting = window.setInterval(() => { if (!editing()) window.location.reload(); }, IDLE_POLL_MS);
    };
    const check = async () => {
      if (checking || waiting !== undefined || document.visibilityState !== 'visible') return;
      checking = true;
      try {
        const response = await fetch('/', { cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'text/html' } });
        const latest = response.ok ? ENTRY.exec(await response.text())?.[1] : undefined;
        if (latest && latest !== loaded) reloadWhenIdle();
      } catch { /* 服务重启的几秒内连不上，下次再查 */ } finally { checking = false; }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') void check(); };
    const timer = window.setInterval(check, CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    void check();
    return () => {
      window.clearInterval(timer); if (waiting !== undefined) window.clearInterval(waiting);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);
}
