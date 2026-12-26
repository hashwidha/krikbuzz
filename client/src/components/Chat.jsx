import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../api/client.js';

const MAX_LEN = 300;

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export default function Chat({
  matchId,
  messages,
  loading,
  error,
  onRetry,
  user,
  onMessageCreated,
  onMessageDeleted,
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const bottomRef = useRef(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length]);

  async function handleSend(e) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || !user) return;
    setSending(true);
    setSendError(null);
    try {
      const res = await apiRequest(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
        method: 'POST',
        body: JSON.stringify({ text: trimmed }),
      });
      setText('');
      onMessageCreated?.(res.message);
    } catch (err) {
      setSendError(err.message);
    } finally {
      setSending(false);
    }
  }

  async function handleDelete(messageId) {
    setDeletingId(messageId);
    setSendError(null);
    try {
      await apiRequest(`/api/matches/${encodeURIComponent(matchId)}/chat/${messageId}`, {
        method: 'DELETE',
      });
      onMessageDeleted?.(messageId);
    } catch (err) {
      setSendError(err.message);
    } finally {
      setDeletingId(null);
    }
  }

  if (loading && messages.length === 0) {
    return (
      <div aria-busy="true" aria-label="Loading fan chat">
        <div className="skeleton" />
        <div className="skeleton" />
      </div>
    );
  }

  if (error && messages.length === 0) {
    return (
      <div className="card state-box" role="alert">
        <p>{error}</p>
        <button type="button" className="btn btn-primary" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="card chat-panel">
      <div className="chat-header">
        <h2 style={{ fontSize: '1rem', margin: 0 }}>Live Fan Chat</h2>
        <span className="badge badge-ok">Moderated</span>
      </div>

      <div className="chat-list" role="log" aria-label="Fan chat messages">
        {messages.length === 0 ? (
          <p className="muted" style={{ textAlign: 'center', margin: '1.25rem 0' }}>
            No messages yet. Kick off the conversation!
          </p>
        ) : (
          messages.map((m) => {
            const isMe = user && Number(m.userId) === Number(user.id);
            return (
              <article key={m.id} className={isMe ? 'chat-msg chat-msg-me' : 'chat-msg'}>
                <div className="chat-msg-head">
                  <span className="chat-author">
                    {m.userName}
                    {m.userRole === 'admin' && <span className="chat-admin-tag">ADMIN</span>}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                    <span className="muted tabular" style={{ fontSize: '0.7rem' }}>
                      {formatTime(m.createdAt)}
                    </span>
                    {user?.role === 'admin' && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger-ghost"
                        disabled={deletingId === m.id}
                        aria-label={`Delete message from ${m.userName}`}
                        onClick={() => handleDelete(m.id)}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
                <p className="chat-msg-text">{m.text}</p>
              </article>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>

      {sendError && (
        <div className="error-box" role="alert" style={{ marginTop: '0.6rem', marginBottom: '0.4rem' }}>
          {sendError}
        </div>
      )}

      {user ? (
        <form onSubmit={handleSend} className="chat-form">
          <label htmlFor="chat-input" className="sr-only">
            Send a chat message
          </label>
          <input
            id="chat-input"
            type="text"
            className="input"
            maxLength={MAX_LEN}
            placeholder="Share your reaction… (no links or abuse)"
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={sending}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={sending || !text.trim()}
          >
            {sending ? 'Sending…' : 'Send'}
          </button>
        </form>
      ) : (
        <p className="muted" style={{ margin: '0.65rem 0 0' }}>
          <Link to="/login">Log in</Link> or <Link to="/signup">sign up</Link> to join the live chat.
        </p>
      )}
    </div>
  );
}
