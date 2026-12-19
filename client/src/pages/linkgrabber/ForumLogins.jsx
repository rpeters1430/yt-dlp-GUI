import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LogIn, Trash2, AlertCircle } from 'lucide-react';
import { api } from '../../api.js';
import { relativeTime } from '../../format.js';
import { useToast } from '../../context/ToastContext.jsx';
import { useDownloads } from '../../context/DownloadsContext.jsx';

const BUTTONS = ['left', 'middle', 'right'];
const STATES = {
  loading: 'Loading…',
  challenge: 'The site is checking the browser. If it shows a box or a puzzle, complete it.',
  login: 'Log in as you normally would, with "Stay logged in" ticked.',
  guest: 'Log in as you normally would, with "Stay logged in" ticked.',
  ok: 'Loaded. Once you are logged in, choose Save and close.',
};

function modifiers(e) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

// The live view of the server's browser. Everything done on it is sent there; nothing is kept here.
function BrowserView({ socket, url, waitingForAuto, onClose }) {
  const [frame, setFrame] = useState(null);
  const [state, setState] = useState('loading');
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const imageRef = useRef(null);
  const sizeRef = useRef(null);
  const lastMoveRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const onFrame = ({ data, width, height }) => {
      sizeRef.current = { width, height };
      setFrame(data);
    };
    const onState = (next) => setState(next.state);
    const onEnd = (outcome) => { if (!cancelled) onClose(outcome); };
    const onDisconnect = () => { if (!cancelled) onClose({ ok: false, message: 'Connection lost; the forum browser was closed' }); };
    socket.on('forum-browser:frame', onFrame);
    socket.on('forum-browser:state', onState);
    socket.on('forum-browser:end', onEnd);
    socket.on('disconnect', onDisconnect);
    // Deferred, so StrictMode's mount-unmount-mount in development opens it once.
    const opening = setTimeout(() => {
      socket.emit('forum-browser:open', { url }, (answer) => {
        if (!cancelled && !answer.ok) onClose({ ok: false, message: answer.error });
      });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(opening);
      socket.off('forum-browser:frame', onFrame);
      socket.off('forum-browser:state', onState);
      socket.off('forum-browser:end', onEnd);
      socket.off('disconnect', onDisconnect);
      socket.emit('forum-browser:cancel', null, () => {});
    };
  }, [socket, url, onClose]);

  const send = useCallback((message) => socket.emit('forum-browser:input', message), [socket]);

  const mouse = useCallback((type, e, extra = {}) => {
    const image = imageRef.current;
    if (!image || !sizeRef.current) return;
    const box = image.getBoundingClientRect();
    send({
      kind: 'mouse',
      type,
      x: ((e.clientX - box.left) / box.width) * sizeRef.current.width,
      y: ((e.clientY - box.top) / box.height) * sizeRef.current.height,
      button: type === 'mouseMoved' || type === 'mouseWheel' ? 'none' : BUTTONS[e.button] || 'left',
      buttons: e.buttons,
      clickCount: type === 'mousePressed' || type === 'mouseReleased' ? Math.max(1, e.detail) : 0,
      ...extra,
    });
  }, [send]);

  // React's onWheel can't stop the page behind from scrolling.
  const started = frame !== null;
  useEffect(() => {
    const image = imageRef.current;
    if (!started || !image) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      mouse('mouseWheel', e, { deltaX: e.deltaX, deltaY: e.deltaY });
    };
    image.addEventListener('wheel', onWheel, { passive: false });
    return () => image.removeEventListener('wheel', onWheel);
  }, [mouse, started]);

  function onMouseMove(e) {
    const now = Date.now();
    if (now - lastMoveRef.current < 40) return;
    lastMoveRef.current = now;
    mouse('mouseMoved', e);
  }

  function onKey(type, e) {
    // Pasting goes through onPaste; Escape and Shift+Tab leave the picture for keyboard users.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
    if (e.key === 'Escape' || (e.key === 'Tab' && e.shiftKey)) return;
    e.preventDefault();
    const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey;
    const typed = e.key === 'Enter' ? '\r' : printable ? e.key : '';
    send({ kind: 'key', type, key: e.key, code: e.code, keyCode: e.keyCode, modifiers: modifiers(e), text: type === 'keyDown' ? typed : '' });
  }

  function typeText(e) {
    e.preventDefault();
    if (!text) return;
    send({ kind: 'text', text });
    setText('');
  }

  function finish() {
    setError('');
    socket.emit('forum-browser:finish', null, (answer) => { if (!answer.ok) setError(answer.error); });
  }

  return (
    <div className="lg-browser">
      <p className="small" role="status">{STATES[state] || STATES.loading}</p>
      {started ? (
        <img
          ref={imageRef}
          className="lg-browser-view"
          src={`data:image/jpeg;base64,${frame}`}
          alt="Live view of the forum"
          tabIndex={0}
          draggable={false}
          onMouseDown={(e) => { e.preventDefault(); e.currentTarget.focus(); mouse('mousePressed', e); }}
          onMouseUp={(e) => mouse('mouseReleased', e)}
          onMouseMove={onMouseMove}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => onKey('keyDown', e)}
          onKeyUp={(e) => onKey('keyUp', e)}
          onPaste={(e) => { e.preventDefault(); send({ kind: 'text', text: e.clipboardData.getData('text') }); }}
        />
      ) : (
        <p className="muted small">
          {waitingForAuto ? 'Waiting for an active crawl to finish with the browser…' : 'Starting the browser…'}
        </p>
      )}
      {error && <div className="alert alert-error"><AlertCircle size={15} />{error}</div>}
      <form className="lg-browser-type" onSubmit={typeText}>
        <input
          type="password"
          autoComplete="off"
          aria-label="Text to type into the forum page"
          placeholder="On a phone: tap a field above, type here, then Type"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="btn-secondary small">Type</button>
        <button type="button" className="small" onClick={finish}>Save and close</button>
        <button type="button" className="btn-ghost small" onClick={() => onClose(null)}>Cancel</button>
      </form>
    </div>
  );
}

// Forums the server's own browser is signed in to. `request` ({ url }) opens it for a thread.
export default function ForumLogins({ request, onRequestUsed }) {
  const showToast = useToast();
  const { subscribeLinkGrabber, getSocket, connected } = useDownloads();
  const [status, setStatus] = useState(null);
  const [address, setAddress] = useState('');
  const [open, setOpen] = useState('');
  const [loginError, setLoginError] = useState('');
  const panelRef = useRef(null);

  useEffect(() => {
    api.getForumBrowser().then(setStatus).catch(() => {});
    return subscribeLinkGrabber((event, next) => {
      if (event === 'forum-browser:status' && next) setStatus(next);
    });
  }, [subscribeLinkGrabber]);

  useEffect(() => {
    if (!request) return;
    onRequestUsed();
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    if (status && !status.available) {
      setLoginError('No browser is installed on this server, so cookies have to be uploaded under Crawler cookies.');
      return;
    }
    if (!connected) {
      setLoginError('Not connected to the server; wait for the connection to come back and try again.');
      return;
    }
    setLoginError('');
    setOpen(request.url);
  }, [request, onRequestUsed, status, connected]);

  const handleClose = useCallback((outcome) => {
    setOpen('');
    if (outcome) {
      setLoginError(outcome.ok ? '' : outcome.message);
      showToast(outcome.message, { error: !outcome.ok });
    }
  }, [showToast]);

  function start(e) {
    e.preventDefault();
    const value = address.trim();
    if (!value) return;
    setLoginError('');
    setOpen(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    setAddress('');
  }

  async function forget(host) {
    if (!window.confirm(`Forget the login for ${host}?`)) return;
    try {
      setStatus(await api.forgetForumLogin(host));
    } catch (err) {
      showToast(err.message, { error: true });
    }
  }

  if (!status) return null;
  const socket = getSocket();

  return (
    <section className="panel" ref={panelRef}>
      <div className="panel-header">
        <h2><LogIn size={16} /> Forum logins</h2>
      </div>
      <p className="panel-description">
        Log in to a forum once in the server&apos;s own browser. It starts again only when the forum stops accepting the saved
        cookies, gets new ones, and shuts down.
      </p>
      {!status.available && <p className="muted small">No browser is installed on this server, so cookies have to be uploaded under Crawler cookies.</p>}
      {loginError && <div className="alert alert-error"><AlertCircle size={15} />{loginError}</div>}

      {status.available && open && socket && connected && (
        <BrowserView key={open} socket={socket} url={open} waitingForAuto={status.running?.mode === 'auto'} onClose={handleClose} />
      )}
      {status.available && !open && (
        <form className="lg-browser-type" onSubmit={start}>
          <input type="text" inputMode="url" required value={address} onChange={(e) => setAddress(e.target.value)} placeholder="forum.example" aria-label="Forum address" />
          <button type="submit" className="btn-secondary small" disabled={!connected}>Log in</button>
        </form>
      )}
      {status.running?.mode === 'auto' && <p className="muted small" role="status">Getting new cookies for {status.running.host}…</p>}

      {status.sites.length > 0 && (
        <ul className="lg-cards">
          {status.sites.map((site) => (
            <li key={site.host} className="lg-card">
              <div className="lg-card-main">
                <span className="lg-card-title">{site.host}</span>
                <span className={`small ${site.needsLogin ? 'lg-error' : 'muted'}`}>
                  {site.needsLogin ? 'Needs you to log in' : site.savedAt ? `Cookies from ${relativeTime(new Date(site.savedAt).toISOString())}` : 'No cookies saved'}
                </span>
              </div>
              <span className="lg-card-actions">
                {status.available && (
                  <button type="button" className="btn-ghost small" disabled={Boolean(open) || !connected} onClick={() => { setLoginError(''); setOpen(`https://${site.host}/`); }}>
                    <LogIn size={14} /> Log in
                  </button>
                )}
                <button type="button" className="btn-ghost small" onClick={() => forget(site.host)} aria-label={`Forget the login for ${site.host}`}>
                  <Trash2 size={14} />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
