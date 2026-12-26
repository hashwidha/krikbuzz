import { useState, useRef, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { apiRequest } from '../api/client.js';

const SUGGESTIONS = [
  "What's the current score?",
  'Who is the top batter?',
  'Who has the most wickets?',
  'How did the last over go?',
  'How many fours and sixes?',
];

export default function AskMatch({ matchId, user }) {
  const [question, setQuestion] = useState('');
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef(null);

  const SpeechRecognitionImpl =
    typeof window !== 'undefined'
      ? window.SpeechRecognition || window.webkitSpeechRecognition
      : null;

  useEffect(() => {
    return () => {
      recognitionRef.current?.stop();
    };
  }, []);

  function toggleVoice() {
    if (!user || loading) return;
    if (!SpeechRecognitionImpl) {
      setError('Voice input is not supported in this browser. Try Chrome or Edge.');
      return;
    }

    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }

    setError(null);
    const recognition = new SpeechRecognitionImpl();
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => setListening(true);
    recognition.onend = () => setListening(false);
    recognition.onerror = (evt) => {
      setListening(false);
      if (evt?.error === 'not-allowed' || evt?.error === 'service-not-allowed') {
        setError('Microphone permission denied. Allow mic access to ask by voice.');
      } else if (evt?.error === 'no-speech') {
        setError('No speech detected. Please try speaking again.');
      } else if (evt?.error === 'audio-capture') {
        setError('No microphone was found on this device.');
      } else if (evt?.error !== 'aborted') {
        setError('Could not capture voice input. Please try again.');
      }
    };
    recognition.onresult = (evt) => {
      const transcript = evt?.results?.[0]?.[0]?.transcript?.trim();
      if (transcript) {
        setQuestion(transcript);
        submitQuestion(transcript);
      }
    };

    recognitionRef.current = recognition;
    recognition.start();
  }

  async function submitQuestion(qText) {
    const clean = qText.trim();
    if (!clean || !user) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question: clean }),
      });
      setHistory((prev) => [
        {
          id: Date.now(),
          question: clean,
          answer: res.answer,
          source: res.source,
          snapshot: res.snapshot,
        },
        ...prev,
      ]);
      setQuestion('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(e) {
    e.preventDefault();
    submitQuestion(question);
  }

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
        <h2 style={{ fontSize: '1rem', margin: 0 }}>Ask the Match</h2>
        <span className="badge badge-ok">Grounded</span>
      </div>
      <p className="muted" style={{ margin: '0.35rem 0 0.75rem' }}>
        Ask anything about the live score, top batters, bowlers, boundaries, extras, or target. Answers use live match data only.
      </p>

      <div className="ask-chips" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            type="button"
            className="chip-btn"
            disabled={!user || loading}
            onClick={() => submitQuestion(s)}
          >
            {s}
          </button>
        ))}
      </div>

      {error && (
        <div className="error-box" role="alert" style={{ marginTop: '0.6rem' }}>
          {error}
        </div>
      )}

      {user ? (
        <form onSubmit={handleSubmit} className="chat-form" style={{ marginTop: '0.65rem' }}>
          <label htmlFor="ask-input" className="sr-only">
            Ask a question about the match
          </label>
          <input
            id="ask-input"
            type="text"
            className="input"
            maxLength={240}
            placeholder={listening ? 'Listening… speak your question' : 'e.g. How many runs do they need to win?'}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={loading}
          />
          {SpeechRecognitionImpl && (
            <button
              type="button"
              className={listening ? 'btn btn-mic-active' : 'btn'}
              aria-pressed={listening}
              aria-label={listening ? 'Stop voice input' : 'Ask by voice'}
              title={listening ? 'Stop listening' : 'Ask by voice'}
              disabled={loading}
              onClick={toggleVoice}
            >
              {listening ? 'Stop' : 'Mic'}
            </button>
          )}
          <button type="submit" className="btn btn-primary" disabled={loading || question.trim().length < 2}>
            {loading ? 'Asking…' : 'Ask'}
          </button>
        </form>
      ) : (
        <p className="muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
          <Link to="/login">Log in</Link> or <Link to="/signup">sign up</Link> to ask questions about the match.
        </p>
      )}

      {history.length > 0 && (
        <div className="ask-history" aria-live="polite">
          {history.map((item) => (
            <article key={item.id} className="ask-item">
              <p className="ask-q">Q: {item.question}</p>
              <p className="ask-a">{item.answer}</p>
              <div className="ask-meta tabular">
                <span>
                  {item.source === 'llm' ? 'AI grounded in match DB' : 'Verified match stats'}
                </span>
                {item.snapshot?.score && (
                  <span>
                    Inn {item.snapshot.innings} · {item.snapshot.score.runs}/{item.snapshot.score.wickets} ({item.snapshot.score.overs} ov)
                  </span>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
