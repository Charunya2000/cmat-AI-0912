/**
 * WeakQuestionsModal.jsx
 * Kaiser Permanente · Interactive popup for viewing all weak questions from critical gaps
 *
 * Displays a searchable, filterable list of all weak questions from a specific criterion.
 * Each question can be clicked to open the detailed QuestionGapModal for improvement suggestions.
 *
 * Opens as a modal with blurred background overlay.
 */

import { useState, useMemo } from "react";

export function WeakQuestionsModal({ criterion, questions, onQuestionClick, onClose }) {
  const [searchText, setSearchText] = useState("");
  const [sortBy, setSortBy] = useState("score"); // 'score' or 'text'

  if (!criterion || !questions || questions.length === 0) return null;

  const normalizedScore = (question) => {
    const score = Number(question?.score);
    if (!Number.isFinite(score)) return 101;
    return Number(question?.scoreScale) === 5 ? score * 20 : score;
  };

  const scoreLabel = (question) => {
    const score = Number(question?.score);
    if (!Number.isFinite(score)) return question?.criterionScore ? `Criterion ${question.criterionScore}%` : "Needs review";
    return Number(question?.scoreScale) === 5 ? `${score}/5` : `${score}/100`;
  };

  const getScoreIcon = (question) => {
    const score = normalizedScore(question);
    if (score >= 80) return "✅";
    if (score >= 50) return "⚠️";
    return "❌";
  };

  // Filter questions by search text
  const filteredQuestions = useMemo(() => {
    if (!searchText.trim()) return questions;
    const lower = searchText.toLowerCase();
    return questions.filter((q) =>
      q.text?.toLowerCase().includes(lower) ||
      q.rfpQuestionText?.toLowerCase().includes(lower) ||
      q.rfpQuestionRef?.toLowerCase().includes(lower) ||
      q.whyLow?.toLowerCase().includes(lower)
    );
  }, [questions, searchText]);

  // Sort questions
  const sortedQuestions = useMemo(() => {
    const sorted = [...filteredQuestions];
    if (sortBy === "score") {
      sorted.sort((a, b) => normalizedScore(a) - normalizedScore(b));
    } else if (sortBy === "text") {
      sorted.sort((a, b) => String(a.rfpQuestionText || a.text || "").localeCompare(String(b.rfpQuestionText || b.text || "")));
    }
    return sorted;
  }, [filteredQuestions, sortBy]);

  const handleQuestionClick = (question) => {
    if (onQuestionClick) {
      onQuestionClick(question, criterion);
    }
  };

  return (
    <>
      {/* Blurred background overlay */}
      <div
        className="weak-questions-modal-overlay"
        onClick={onClose}
        role="presentation"
      />

      {/* Modal content */}
      <div className="weak-questions-modal">
        {/* Header */}
        <div className="weak-questions-modal-header">
          <div className="weak-questions-modal-title-section">
            <div className="weak-questions-criterion-badge">
              {criterion?.criterionLabel || "Weak Questions"}
            </div>
            <h2 className="weak-questions-modal-title">
              Weak Questions — {sortedQuestions.length} item{sortedQuestions.length !== 1 ? "s" : ""}
            </h2>
          </div>
          <button
            className="weak-questions-modal-close"
            onClick={onClose}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Search and filter bar */}
        <div className="weak-questions-modal-toolbar">
          <input
            type="text"
            placeholder="Search questions..."
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            className="weak-questions-search-input"
          />
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            className="weak-questions-sort-select"
          >
            <option value="score">Sort by Score</option>
            <option value="text">Sort A–Z</option>
          </select>
        </div>

        {/* Body — scrollable list */}
        <div className="weak-questions-modal-body">
          {sortedQuestions.length === 0 ? (
            <div className="weak-questions-empty">
              <p>No questions match your search.</p>
            </div>
          ) : (
            <div className="weak-questions-list">
              {sortedQuestions.map((question, idx) => (
                <div
                  key={idx}
                  className="weak-question-item"
                  onClick={() => handleQuestionClick(question)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleQuestionClick(question);
                    }
                  }}
                >
                  <div className="weak-question-score-icon">
                    {getScoreIcon(question)}
                  </div>
                  <div className="weak-question-content">
                    <div className="weak-question-text">
                      {question.questionNumber && (
                        <span className="weak-question-number">
                          {question.questionNumber}.{" "}
                        </span>
                      )}
                      {question.rfpQuestionRef && (
                        <span className="weak-question-rfp-ref">
                          ({question.rfpQuestionRef})
                        </span>
                      )}
                      {question.rfpQuestionText || question.text}
                    </div>
                    {question.rfpQuestionText && question.text && question.rfpQuestionText !== question.text && (
                      <div className="weak-question-gap-text">
                        Gap: {question.text}
                      </div>
                    )}
                    {question.whyLow && (
                      <div className="weak-question-why-low">
                        {question.whyLow}
                      </div>
                    )}
                  </div>
                  <div className="weak-question-score">
                    {scoreLabel(question)}
                  </div>
                  <div className="weak-question-arrow">→</div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="weak-questions-modal-footer">
          <button
            className="weak-questions-modal-btn-secondary"
            onClick={onClose}
          >
            Close
          </button>
          <p className="weak-questions-footer-hint">
            Click any question to see detailed improvement suggestions
          </p>
        </div>
      </div>

      <style>{`
        .weak-questions-modal-overlay {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
          background: rgba(0, 0, 0, 0.4);
          backdrop-filter: blur(4px);
          -webkit-backdrop-filter: blur(4px);
          z-index: 1000;
          animation: weak-questions-overlay-fade-in 0.2s ease-out;
        }

        @keyframes weak-questions-overlay-fade-in {
          from {
            opacity: 0;
          }
          to {
            opacity: 1;
          }
        }

        .weak-questions-modal {
          position: fixed;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          z-index: 1001;
          width: 90%;
          max-width: 700px;
          max-height: 85vh;
          display: flex;
          flex-direction: column;
          background: white;
          border-radius: 16px;
          box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
          animation: weak-questions-modal-pop 0.3s cubic-bezier(0.34, 1.56, 0.64, 1);
          overflow: hidden;
        }

        @keyframes weak-questions-modal-pop {
          from {
            opacity: 0;
            transform: translate(-50%, -48%) scale(0.95);
          }
          to {
            opacity: 1;
            transform: translate(-50%, -50%) scale(1);
          }
        }

        .weak-questions-modal-header {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          padding: 24px;
          border-bottom: 1px solid #E2E8F0;
          flex-shrink: 0;
          background: linear-gradient(135deg, rgba(0, 59, 113, 0.02) 0%, rgba(0, 107, 166, 0.02) 100%);
        }

        .weak-questions-modal-title-section {
          flex: 1;
          min-width: 0;
        }

        .weak-questions-criterion-badge {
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

        .weak-questions-modal-title {
          font-size: 18px;
          font-weight: 700;
          color: #0F1E37;
          margin: 0;
          line-height: 1.4;
          word-break: break-word;
        }

        .weak-questions-modal-close {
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

        .weak-questions-modal-close:hover {
          background: #F1F5F9;
          color: #0F1E37;
          border-color: #CBD5E1;
        }

        .weak-questions-modal-toolbar {
          display: flex;
          gap: 12px;
          padding: 16px 24px;
          border-bottom: 1px solid #E2E8F0;
          background: #FAFBFC;
          flex-shrink: 0;
          flex-wrap: wrap;
          align-items: center;
        }

        .weak-questions-search-input {
          flex: 1;
          min-width: 180px;
          padding: 10px 12px;
          font-size: 13px;
          border: 1px solid #CBD5E1;
          border-radius: 8px;
          background: white;
          color: #0F1E37;
          transition: all 0.15s;
        }

        .weak-questions-search-input:focus {
          outline: none;
          border-color: #006BA6;
          box-shadow: 0 0 0 3px rgba(0, 107, 166, 0.1);
        }

        .weak-questions-search-input::placeholder {
          color: #94A3B8;
        }

        .weak-questions-sort-select {
          padding: 10px 12px;
          font-size: 13px;
          border: 1px solid #CBD5E1;
          border-radius: 8px;
          background: white;
          color: #0F1E37;
          cursor: pointer;
          transition: all 0.15s;
        }

        .weak-questions-sort-select:hover,
        .weak-questions-sort-select:focus {
          border-color: #006BA6;
          outline: none;
        }

        .weak-questions-modal-body {
          flex: 1;
          overflow-y: auto;
          padding: 16px;
          display: flex;
          flex-direction: column;
          gap: 0;
          background: white;
        }

        .weak-questions-modal-body::-webkit-scrollbar {
          width: 6px;
        }

        .weak-questions-modal-body::-webkit-scrollbar-thumb {
          background: #CBD5E1;
          border-radius: 3px;
        }

        .weak-questions-modal-body::-webkit-scrollbar-thumb:hover {
          background: #94A3B8;
        }

        .weak-questions-empty {
          display: flex;
          align-items: center;
          justify-content: center;
          height: 200px;
          color: #94A3B8;
          font-size: 14px;
        }

        .weak-questions-list {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }

        .weak-question-item {
          display: flex;
          align-items: center;
          gap: 12px;
          padding: 14px;
          border: 1px solid #E2E8F0;
          border-radius: 10px;
          cursor: pointer;
          transition: all 0.15s;
          background: white;
        }

        .weak-question-item:hover {
          background: #F8FAFC;
          border-color: #CBD5E1;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
        }

        .weak-question-item:focus-visible {
          outline: none;
          box-shadow: 0 0 0 3px rgba(0, 107, 166, 0.2);
        }

        .weak-question-score-icon {
          font-size: 16px;
          flex-shrink: 0;
        }

        .weak-question-content {
          flex: 1;
          min-width: 0;
          display: flex;
          flex-direction: column;
          gap: 4px;
        }

        .weak-question-text {
          font-size: 13px;
          font-weight: 600;
          color: #0F1E37;
          line-height: 1.4;
          word-break: break-word;
        }

        .weak-question-number {
          font-weight: 700;
          color: #006BA6;
          margin-right: 2px;
        }

        .weak-question-rfp-ref {
          display: inline-block;
          font-size: 11px;
          color: #003B71;
          background: rgba(0, 59, 113, 0.08);
          border-radius: 999px;
          padding: 2px 7px;
          font-weight: 700;
          margin: 0 6px 0 4px;
          white-space: nowrap;
        }

        .weak-question-gap-text {
          font-size: 12px;
          color: #64748B;
          line-height: 1.4;
          word-break: break-word;
        }

        .weak-question-why-low {
          font-size: 12px;
          color: #64748B;
          line-height: 1.4;
          word-break: break-word;
        }

        .weak-question-score {
          font-size: 12px;
          font-weight: 700;
          color: #006BA6;
          background: rgba(0, 107, 166, 0.08);
          padding: 4px 8px;
          border-radius: 6px;
          flex-shrink: 0;
          white-space: nowrap;
        }

        .weak-question-arrow {
          font-size: 16px;
          color: #94A3B8;
          flex-shrink: 0;
          transition: all 0.15s;
        }

        .weak-question-item:hover .weak-question-arrow {
          color: #006BA6;
        }

        .weak-questions-modal-footer {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 16px 24px;
          border-top: 1px solid #E2E8F0;
          background: #FAFBFC;
          flex-shrink: 0;
          gap: 12px;
        }

        .weak-questions-modal-btn-secondary {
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

        .weak-questions-modal-btn-secondary:hover {
          background: #F1F5F9;
          border-color: #94A3B8;
        }

        .weak-questions-footer-hint {
          font-size: 12px;
          color: #94A3B8;
          margin: 0;
          flex: 1;
          text-align: right;
        }

        /* Mobile responsive */
        @media (max-width: 640px) {
          .weak-questions-modal {
            width: 95%;
            max-height: 90vh;
          }

          .weak-questions-modal-header {
            padding: 18px;
          }

          .weak-questions-modal-toolbar {
            padding: 12px 18px;
            flex-direction: column;
            align-items: stretch;
          }

          .weak-questions-search-input {
            min-width: unset;
          }

          .weak-questions-modal-body {
            padding: 12px;
          }

          .weak-question-item {
            flex-wrap: wrap;
            gap: 8px;
          }

          .weak-question-content {
            width: 100%;
          }

          .weak-question-score {
            order: 3;
          }

          .weak-question-arrow {
            order: 4;
          }

          .weak-questions-modal-title {
            font-size: 16px;
          }

          .weak-questions-modal-footer {
            flex-direction: column;
            align-items: stretch;
          }

          .weak-questions-modal-btn-secondary {
            width: 100%;
          }

          .weak-questions-footer-hint {
            text-align: center;
          }
        }
      `}</style>
    </>
  );
}