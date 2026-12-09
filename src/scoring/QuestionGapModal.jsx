/**
 * QuestionGapModal.jsx
 * Kaiser Permanente · Interactive popup for RFP scoring gap details
 *
 * Displays gap analysis for a single weak Q&A item:
 * - Current response excerpt
 * - Why it scored low
 * - Missing elements (checklist)
 * - Specific suggestions
 * - Rewrite example
 *
 * Opens as a modal with blurred background overlay.
 */

import { useState } from "react";

export function QuestionGapModal({ gap, criterion, onBack, onClose }) {
  const [copied, setCopied] = useState(false);

  if (!gap) return null;

  const handleCopyExample = () => {
    navigator.clipboard.writeText(gap.rewriteExample);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <>
      {/* Blurred background overlay */}
      <div
        className="question-gap-modal-overlay"
        onClick={onClose}
        role="presentation"
      />

      {/* Modal content */}
      <div className="question-gap-modal">
        {/* Header */}
        <div className="question-gap-modal-header">
          <div className="question-gap-modal-title-section">
            {onBack && (
              <button
                type="button"
                className="question-gap-back-btn"
                onClick={onBack}
              >
                ← Back to question list
              </button>
            )}
            <div className="question-gap-modal-header-top">
              <div className="question-gap-criterion-badge">
                {criterion?.criterionLabel || "Question Analysis"}
              </div>
              {gap.rfpQuestionRef && (
                <div className="question-gap-rfp-ref-badge">
                  {gap.rfpQuestionRef}
                </div>
              )}
            </div>
            <h2 className="question-gap-modal-title">{gap.rfpQuestionText || gap.text}</h2>
          </div>
          <button
            className="question-gap-modal-close"
            onClick={onClose}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Body — scrollable content */}
        <div className="question-gap-modal-body">
          {gap.rfpQuestionText && gap.text && gap.rfpQuestionText !== gap.text && (
            <section className="question-gap-section">
              <h3 className="question-gap-section-title">Targeted Gap</h3>
              <p className="question-gap-section-text">{gap.text}</p>
            </section>
          )}

          {/* Why it scored low */}
          {gap.whyLow && (
            <section className="question-gap-section">
              <h3 className="question-gap-section-title">📉 Why It Scored Low</h3>
              <p className="question-gap-section-text">{gap.whyLow}</p>
            </section>
          )}

          {/* Missing elements */}
          {gap.missingElements?.length > 0 && (
            <section className="question-gap-section">
              <h3 className="question-gap-section-title">✓ Missing Elements</h3>
              <ul className="question-gap-checklist">
                {gap.missingElements.map((element, idx) => (
                  <li key={idx} className="question-gap-checklist-item">
                    <input
                      type="checkbox"
                      className="question-gap-checklist-box"
                      id={`element-${idx}`}
                      disabled
                    />
                    <label
                      htmlFor={`element-${idx}`}
                      className="question-gap-checklist-label"
                    >
                      {element}
                    </label>
                  </li>
                ))}
              </ul>
              <p className="question-gap-helper-text">
                These elements would strengthen your response and help meet this criterion.
              </p>
            </section>
          )}

          {/* Specific suggestions */}
          {gap.suggestions?.length > 0 && (
            <section className="question-gap-section">
              <h3 className="question-gap-section-title">💡 How to Improve</h3>
              <ol className="question-gap-suggestions">
                {gap.suggestions.map((suggestion, idx) => (
                  <li key={idx} className="question-gap-suggestion-item">
                    {suggestion}
                  </li>
                ))}
              </ol>
            </section>
          )}

          {/* Rewrite example */}
          {gap.rewriteExample && (
            <section className="question-gap-section">
              <h3 className="question-gap-section-title">📝 Suggested Rewrite</h3>
              <div className="question-gap-example-box">
                <p className="question-gap-example-text">{gap.rewriteExample}</p>
              </div>
              <button
                className="question-gap-copy-btn"
                onClick={handleCopyExample}
              >
                {copied ? "✓ Copied!" : "📋 Copy to clipboard"}
              </button>
            </section>
          )}
        </div>

        {/* Footer actions */}
        <div className="question-gap-modal-footer">
          {onBack && (
            <button
              className="question-gap-modal-btn-secondary"
              onClick={onBack}
            >
              ← Back
            </button>
          )}
          <button
            className="question-gap-modal-btn-secondary"
            onClick={onClose}
          >
            Close
          </button>
          <p className="question-gap-footer-hint">
            Apply these improvements to strengthen your proposal's response to this criterion.
          </p>
        </div>
      </div>

      <style>{`
        .question-gap-modal-overlay {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
          background: rgba(0, 0, 0, 0.4);
          backdrop-filter: blur(4px);
          -webkit-backdrop-filter: blur(4px);
          z-index: 1002;
          animation: question-gap-overlay-fade-in 0.2s ease-out;
        }

        @keyframes question-gap-overlay-fade-in {
          from {
            opacity: 0;
          }
          to {
            opacity: 1;
          }
        }

        .question-gap-modal {
          position: fixed;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          z-index: 1003;
          width: 90%;
          max-width: 600px;
          max-height: 80vh;
          display: flex;
          flex-direction: column;
          background: white;
          border-radius: 16px;
          box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
          animation: question-gap-modal-pop 0.3s cubic-bezier(0.34, 1.56, 0.64, 1);
          overflow: hidden;
        }

        @keyframes question-gap-modal-pop {
          from {
            opacity: 0;
            transform: translate(-50%, -48%) scale(0.95);
          }
          to {
            opacity: 1;
            transform: translate(-50%, -50%) scale(1);
          }
        }

        .question-gap-modal-header {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          padding: 24px;
          border-bottom: 1px solid #E2E8F0;
          flex-shrink: 0;
          background: linear-gradient(135deg, rgba(0, 59, 113, 0.02) 0%, rgba(0, 107, 166, 0.02) 100%);
        }

        .question-gap-modal-title-section {
          flex: 1;
          min-width: 0;
        }

        .question-gap-back-btn {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          margin-bottom: 12px;
          border: 1px solid rgba(0, 107, 166, 0.18);
          background: white;
          color: #006BA6;
          border-radius: 999px;
          padding: 6px 10px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          font-family: inherit;
          transition: all 0.15s;
        }

        .question-gap-back-btn:hover {
          background: rgba(0, 107, 166, 0.08);
          border-color: rgba(0, 107, 166, 0.3);
        }

        .question-gap-criterion-badge {
          display: inline-block;
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.5px;
          color: #006BA6;
          background: rgba(0, 107, 166, 0.1);
          padding: 4px 10px;
          border-radius: 6px;
          margin-bottom: 8px;
          text-transform: uppercase;
        }

        .question-gap-modal-header-top {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 8px;
          flex-wrap: wrap;
        }

        .question-gap-rfp-ref-badge {
          display: inline-block;
          font-size: 11px;
          font-weight: 600;
          color: #64748B;
          background: rgba(148, 163, 184, 0.08);
          padding: 4px 8px;
          border-radius: 4px;
          border: 1px solid rgba(148, 163, 184, 0.15);
          white-space: nowrap;
        }

        .question-gap-modal-title {
          font-size: 18px;
          font-weight: 700;
          color: #0F1E37;
          margin: 0;
          line-height: 1.4;
          word-break: break-word;
        }

        .question-gap-modal-close {
          flex-shrink: 0;
          width: 32px;
          height: 32px;
          display: flex;
          align-items: center;
          justify-content: center;
          background: transparent;
          border: 1px solid #E2E8F0;
          border-radius: 8px;
          cursor: pointer;
          color: #64748B;
          font-size: 18px;
          transition: all 0.15s;
          margin-left: 16px;
        }

        .question-gap-modal-close:hover {
          background: #F1F5F9;
          color: #0F1E37;
          border-color: #CBD5E1;
        }

        .question-gap-modal-body {
          flex: 1;
          overflow-y: auto;
          padding: 24px;
          display: flex;
          flex-direction: column;
          gap: 20px;
        }

        .question-gap-modal-body::-webkit-scrollbar {
          width: 6px;
        }

        .question-gap-modal-body::-webkit-scrollbar-thumb {
          background: #CBD5E1;
          border-radius: 3px;
        }

        .question-gap-modal-body::-webkit-scrollbar-thumb:hover {
          background: #94A3B8;
        }

        .question-gap-section {
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        .question-gap-section-title {
          font-size: 14px;
          font-weight: 700;
          color: #0F1E37;
          margin: 0;
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .question-gap-section-text {
          font-size: 14px;
          line-height: 1.6;
          color: #475569;
          margin: 0;
        }

        .question-gap-checklist {
          list-style: none;
          padding: 0;
          margin: 0;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }

        .question-gap-checklist-item {
          display: flex;
          align-items: center;
          gap: 10px;
        }

        .question-gap-checklist-box {
          width: 18px;
          height: 18px;
          flex-shrink: 0;
          cursor: pointer;
          accent-color: #006BA6;
        }

        .question-gap-checklist-label {
          font-size: 13.5px;
          color: #334155;
          cursor: text;
          flex: 1;
        }

        .question-gap-helper-text {
          font-size: 12px;
          color: #94A3B8;
          margin: 8px 0 0;
          font-style: italic;
        }

        .question-gap-suggestions {
          list-style: decimal;
          list-style-position: inside;
          padding: 0;
          margin: 0;
          display: flex;
          flex-direction: column;
          gap: 10px;
        }

        .question-gap-suggestion-item {
          font-size: 13.5px;
          line-height: 1.5;
          color: #334155;
          padding-left: 6px;
        }

        .question-gap-example-box {
          background: #F8FAFC;
          border: 1px solid #E2E8F0;
          border-radius: 10px;
          padding: 14px;
          position: relative;
        }

        .question-gap-example-text {
          font-size: 13.5px;
          line-height: 1.6;
          color: #334155;
          margin: 0;
          font-weight: 500;
        }

        .question-gap-copy-btn {
          margin-top: 10px;
          padding: 8px 14px;
          font-size: 12px;
          font-weight: 600;
          color: #006BA6;
          background: rgba(0, 107, 166, 0.08);
          border: 1px solid rgba(0, 107, 166, 0.2);
          border-radius: 8px;
          cursor: pointer;
          transition: all 0.15s;
          align-self: flex-start;
        }

        .question-gap-copy-btn:hover {
          background: rgba(0, 107, 166, 0.15);
          border-color: rgba(0, 107, 166, 0.3);
        }

        .question-gap-modal-footer {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 16px 24px;
          border-top: 1px solid #E2E8F0;
          background: #FAFBFC;
          flex-shrink: 0;
          gap: 12px;
        }

        .question-gap-modal-btn-secondary {
          padding: 10px 20px;
          font-size: 13px;
          font-weight: 600;
          color: #475569;
          background: white;
          border: 1px solid #CBD5E1;
          border-radius: 8px;
          cursor: pointer;
          transition: all 0.15s;
          flex-shrink: 0;
        }

        .question-gap-modal-btn-secondary:hover {
          background: #F1F5F9;
          border-color: #94A3B8;
        }

        .question-gap-footer-hint {
          font-size: 12px;
          color: #94A3B8;
          margin: 0;
          flex: 1;
          text-align: right;
        }

        /* Mobile responsive */
        @media (max-width: 640px) {
          .question-gap-modal {
            width: 95%;
            max-height: 90vh;
          }

          .question-gap-modal-header {
            padding: 18px;
          }

          .question-gap-modal-body {
            padding: 18px;
          }

          .question-gap-modal-title {
            font-size: 16px;
          }

          .question-gap-modal-footer {
            flex-direction: column;
            align-items: stretch;
          }

          .question-gap-modal-btn-secondary {
            width: 100%;
          }

          .question-gap-footer-hint {
            text-align: center;
          }
        }
      `}</style>
    </>
  );
}