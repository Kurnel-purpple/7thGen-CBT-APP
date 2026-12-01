/**
 * bulkImportParser.js
 *
 * Deterministic, hierarchy-aware bulk question parser for the CBT exam app.
 * Vanilla JS — no dependencies, no framework.
 *
 * Supports:
 *   - Objective (MCQ) questions with (a) (b) (c) inline or multiline options
 *   - Theory questions with up to 3 hierarchy levels:
 *       Level 1 → Main question   (1.)
 *       Level 2 → Alphabetic child (a.)
 *       Level 3 → Roman numeral grandchild (i. ii. iii.)
 *   - THEORY section marker to force-classify a section
 *   - Human-formatting inconsistencies (tabs, a) vs a., 1) vs 1., mixed indent)
 *
 * Usage:
 *   const questions = window.BulkImportParser.parse(rawText);
 *   // Each item: { type, questionNumber, text, options?, children? }
 */
window.BulkImportParser = (function () {

    // =================================================================
    // ROMAN NUMERAL LOOKUP
    // =================================================================
    const ROMAN_SET = new Set([
        'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'
    ]);

    // =================================================================
    // PHASE 1 — TEXT NORMALIZATION
    // =================================================================

    /**
     * Pre-parser cleaner: normalize spacing and formatting issues before
     * structural detection. Order matters — run before any regex matching.
     *
     * Handles:
     *   "(a)Fish"       → "(a) Fish"   (missing space after parenthesized marker)
     *   "1.Define"      → "1. Define"  (missing space after numbered marker)
     *   "1a.Define"     → "1a. Define" (missing space after combined marker)
     *   "iii.text"      → "iii. text"  (multi-letter roman without space)
     */
    function normalizeInput(raw) {
        return raw
            .replace(/\r\n/g, '\n')                              // Windows CRLF → LF
            .replace(/\r/g, '\n')                                // Old Mac CR → LF
            .replace(/\t/g, '    ')                              // Tabs → 4 spaces
            // Add space after parenthesized markers: (a)Fish → (a) Fish
            .replace(/(\([a-zA-Z0-9]+\))(\S)/g, '$1 $2')
            // Add space after numbered marker period: 1.Define → 1. Define
            // But NOT "1.a" / "1.b" (number-dot-single-letter) — combined marker handled later
            .replace(/^(\s*\d+)\.((?![a-zA-Z](?:[.\)\s]|$))[^\s])/gm, '$1. $2')
            // Add space after combined marker period: 1a.Define → 1a. Define
            .replace(/^(\s*\d+[a-z])\.([\S])/gm, '$1. $2')
            // Add space after multi-letter roman numeral period: iii.text → iii. text
            .replace(/^(\s*(?:ii|iii|iv|vi|vii|viii|ix))\.([\S])/gim, '$1. $2')
            .replace(/[^\S\n]+$/gm, '')                         // Trim trailing whitespace per line
            .replace(/\n{3,}/g, '\n\n');                        // Collapse 3+ blank lines → 2
    }

    /**
     * Normalize marker formats before parsing.
     *
     * Converts:
     *   "1) "   → "1. "   — main question with closing paren
     *   "(i) "  → "i. "   — parenthesized roman numeral
     *   "ii) "  → "ii. "  — roman numeral with closing paren
     *   "a) "   → "a. "   — single letter with closing paren
     *
     * Only matches at the start of a line (after optional indent).
     */
    function normalizeMarkers(text) {
        return text
            // "1) " → "1. " — main question number variant
            .replace(/^(\s*\d+)\)\s*/gm, '$1. ')
            // "(i)/(iv)/etc. " → "i. " — parenthesized roman numeral at line start
            .replace(/^(\s*)\((i{1,3}|iv|ix|vi{0,3})\)\s*/gim, '$1$2. ')
            // "ii) "/"iii) " → "ii. " — roman numeral + closing paren at line start
            .replace(/^(\s*(?:ii|iii|iv|vi|vii|viii|ix))\)\s*/gim, '$1. ')
            // "a) " → "a. " — single letter option/child variant
            .replace(/^(\s*[a-zA-Z])\)\s*/gm, '$1. ');
    }

    /**
     * Expand combined number+letter markers into separate lines so that
     * the block splitter groups them correctly under the parent question.
     *
     * Handles all common teacher formats:
     *   "1a. text"   / "1a) text"    → "a. text"  (under question 1)
     *   "1(a) text"  / "1(a). text"  → "a. text"  (under question 1)
     *   "1.a text"   / "1.a. text"   → "a. text"  (under question 1)
     *   "1 a. text"  / "1 a) text"   → "a. text"  (under question 1)
     *
     * The function scans line by line. When it encounters a combined marker,
     * it checks whether the parent question number already has a main-question
     * line emitted. If not, it emits an empty main-question line first
     * (e.g., "1. ") so that splitIntoBlocks creates the block, then emits the
     * sub-question as a standard "a. text" child line inside that block.
     *
     * This runs AFTER normalizeMarkers (which handles ")"-to-"." conversion)
     * and BEFORE splitIntoBlocks.
     */
    function expandCombinedMarkers(text) {
        const lines = text.split('\n');
        const result = [];
        const emittedMainQs = new Set(); // Track which question numbers already have a main line

        // Pre-scan: find all existing standalone main question lines (e.g. "3. Draw the truth table...")
        for (const line of lines) {
            if (/^\s*(\d+)\.\s+/.test(line)) {
                const m = line.match(/^\s*(\d+)\.\s+/);
                if (m) emittedMainQs.add(parseInt(m[1], 10));
            }
        }

        for (const line of lines) {
            const trimmed = line.trim();

            // Pattern: "1a. text" or "1a) text" — number immediately followed by letter
            let m = trimmed.match(/^(\d+)([a-zA-Z])[\.\)]\s*(.*)/);

            // Pattern: "1(a) text" or "1(a). text" — number followed by parenthesized letter
            if (!m) {
                m = trimmed.match(/^(\d+)\(([a-zA-Z])\)\.?\s*(.*)/);
            }

            // Pattern: "1.a text" or "1.a. text" — number dot letter
            if (!m) {
                m = trimmed.match(/^(\d+)\.([a-zA-Z])\.?\s*(.*)/);
            }

            // Pattern: "1 a. text" or "1 a) text" — number space letter dot/paren
            if (!m) {
                m = trimmed.match(/^(\d+)\s+([a-zA-Z])[\.\)]\s*(.*)/);
            }

            if (m) {
                const num = parseInt(m[1], 10);
                const letter = m[2].toLowerCase();
                const rest = m[3];

                // If we haven't seen a standalone main question line for this number yet,
                // emit a placeholder so splitIntoBlocks creates the block
                if (!emittedMainQs.has(num)) {
                    result.push(`${num}. `);
                    emittedMainQs.add(num);
                }

                // Emit the sub-question as a standard child line
                result.push(`${letter}. ${rest}`);
            } else {
                result.push(line);
            }
        }

        return result.join('\n');
    }

    // =================================================================
    // PHASE 2 — MARKER DETECTION UTILITIES
    // =================================================================

    /**
     * TRUE if the line starts a new top-level question.
     * Matches: "1. ", "12. " etc. (number + dot + space).
     * Does NOT match combined markers like "1a. " — those are expanded
     * into separate lines by expandCombinedMarkers() before this runs.
     */
    function isMainQMarker(line) {
        return /^\s*\d+\.\s+/.test(line);
    }

    /**
     * Extract the question number from a main question line.
     * e.g. "3. Draw..." → 3
     */
    function getMainQNumber(line) {
        const m = line.match(/^\s*(\d+)\.\s+/);
        return m ? parseInt(m[1], 10) : 0;
    }

    /**
     * TRUE if the line is a Level 3 roman numeral grandchild marker.
     * Examples: "   i. text", "      iv. text"
     *
     * Rules:
     *   - At start of line (after optional indent)
     *   - Marker must be a known roman numeral (i–x)
     *   - Followed by "." then at least one space
     */
    function isLevel3Marker(line) {
        const m = line.match(/^\s*([a-zA-Z]+)\.\s+/);
        if (!m) return false;
        return ROMAN_SET.has(m[1].toLowerCase());
    }

    /**
     * TRUE if the line is a Level 2 alphabetic child marker.
     * Examples: "a. text", "   b. text"
     *
     * Rules:
     *   - At start of line (after optional indent)
     *   - Exactly ONE letter (prevents "e.g." — next char after dot must be space)
     *   - Followed by "." then at least one space
     *
     * Note: roman numerals (i, v, x) will also pass this test when
     * checked in isolation — use isLevel3Marker first when in L2 context.
     */
    function isLevel2Marker(line) {
        return /^\s*[a-zA-Z]\.\s+/.test(line);
    }

    /**
     * Parse a marker line (L2 or L3) into { label, text }.
     * e.g. "   b. some text" → { label: 'b', text: 'some text' }
     */
    function parseMarkerLine(line) {
        const m = line.match(/^\s*([a-zA-Z]+)\.\s+(.*)/);
        return m ? { label: m[1].toLowerCase(), text: m[2].trim() } : null;
    }

    /**
     * TRUE if line starts with a parenthesized single-letter marker:
     * "(a) text", "(b) text" — used as L2 children in theory sections.
     * After normalization, roman numerals are already converted to "i. ii." format,
     * so only alphabetic children remain in this form.
     */
    function isParenChildMarker(line) {
        return /^\s*\([a-zA-Z]\)\s+/.test(line);
    }

    /**
     * Parse a parenthesized child line into { label, text }.
     * e.g. "   (a) plagiarism" → { label: 'a', text: 'plagiarism' }
     */
    function parseParenMarkerLine(line) {
        const m = line.match(/^\s*\(([a-zA-Z]+)\)\s+(.*)/);
        return m ? { label: m[1].toLowerCase(), text: m[2].trim() } : null;
    }

    // =================================================================
    // PHASE 3 — BLOCK SPLITTING
    // =================================================================

    /**
     * Split normalized text into question blocks.
     * A new block begins whenever a main question marker is detected.
     *
     * Returns: Array of { num: Number, lines: String[] }
     *   where `lines[0]` is the content after the "N. " prefix is stripped.
     *
     * Lines that appear before any numbered question are silently discarded
     * (they're usually headings or blank preamble).
     */
    function splitIntoBlocks(text) {
        const lines = text.split('\n');
        const blocks = [];
        let current = null;

        for (const line of lines) {
            if (isMainQMarker(line)) {
                if (current) blocks.push(current);

                const num = getMainQNumber(line);
                // Strip the leading "N. " from the first content line
                const content = line.replace(/^\s*\d+\.\s+/, '');

                current = { num, lines: [content] };
            } else if (current !== null) {
                current.lines.push(line);
            }
            // Lines before the first numbered question are ignored.
        }

        if (current) blocks.push(current);
        return blocks;
    }

    // =================================================================
    // PHASE 4 — OBJECTIVE DETECTION
    // =================================================================

    /**
     * A block is OBJECTIVE only if it contains >= 2 occurrences of the
     * pattern "(letter) " (letter followed by a space).
     *
     * Detection is done inside the block text only — not globally —
     * to avoid cross-contamination between questions.
     *
     * This prevents words like "vanilla." inside normal sentences from
     * being misclassified (those don't match the "(letter)" format).
     */
    /**
     * Recognise options written without brackets and rewrite them to the
     * "(a) " form the rest of the parser understands. Teachers paste from
     * Word in whatever style they use; brackets shouldn't be required.
     *
     *   Inline, on one line, in order from A, at least two:
     *     "Data are raw __. A. facts B. information C. programs"
     *     "... A) facts B) information"   "... a. facts b. info"   "... a) x b) y"
     *   On their own lines, CAPITAL letters only, in order from A:
     *     "A. facts" / "B. information"   (or "A) facts")
     *
     * Deliberately NOT options (stay theory sub-questions, as the format
     * guide documents):
     *   - lowercase "a. / b." each on its own line
     *   - inline items after a colon: "Define the following: a. RAM b. ROM"
     *   - capital-letter lines that read like questions (end in "?") or are
     *     long sentences
     * Mutates and returns the block.
     */
    function normalizeLetterOptions(block) {
        const MAX_LETTERS = 8; // A–H

        // ── Inline: a run A, B, (C…) on one line ──
        for (let li = 0; li < block.lines.length; li++) {
            const line = block.lines[li];
            const re = /(^|\s)([A-Ha-h])[.)](?=\s)/g;
            const found = [];
            let m;
            while ((m = re.exec(line))) found.push({ idx: m.index + m[1].length, ch: m[2] });
            for (let s = 0; s < found.length; s++) {
                if (found[s].ch !== 'a' && found[s].ch !== 'A') continue;
                const upper = found[s].ch === 'A';
                const run = [found[s]];
                for (let k = s + 1; k < found.length && run.length < MAX_LETTERS; k++) {
                    const want = String.fromCharCode((upper ? 65 : 97) + run.length);
                    if (found[k].ch === want) run.push(found[k]);
                }
                if (run.length < 2) continue;
                // Text before A on this line, or earlier lines, is the stem.
                const stemHere = line.slice(0, run[0].idx).trim();
                if (!stemHere && li === 0) continue;
                const stem = (li === 0 ? stemHere : (block.lines.slice(0, li).join(' ') + ' ' + stemHere)).trim();
                if (/:\s*$/.test(stem)) continue; // "Define the following: a. … b. …"
                let out = line;
                for (let r = run.length - 1; r >= 0; r--) {
                    const at = run[r].idx;
                    out = out.slice(0, at) + '(' + run[r].ch.toLowerCase() + ') ' + out.slice(at + 2).replace(/^\s+/, '');
                }
                block.lines[li] = out;
                return block;
            }
        }

        // ── Own lines: "A. x" / "B. y" in capitals, in order ──
        const optLines = [];
        for (let li = 1; li < block.lines.length; li++) {
            const mm = block.lines[li].match(/^\s*([A-H])[.)]\s+(.+)$/);
            if (mm) optLines.push({ li, ch: mm[1], text: mm[2].trim() });
        }
        if (optLines.length >= 2 && optLines[0].ch === 'A') {
            const run = [optLines[0]];
            for (let k = 1; k < optLines.length; k++) {
                if (optLines[k].ch === String.fromCharCode(65 + run.length)) run.push(optLines[k]);
            }
            const looksLikeOptions = run.length >= 2 && run.every(o => o.text.length <= 120 && !/\?\s*$/.test(o.text));
            if (looksLikeOptions) {
                run.forEach(o => { block.lines[o.li] = '(' + o.ch.toLowerCase() + ') ' + o.text; });
            }
        }
        return block;
    }

    function isObjectiveBlock(block) {
        const joined = block.lines.join(' ');
        const matches = joined.match(/\([a-zA-Z]\)\s+/g);
        return !!(matches && matches.length >= 2);
    }

    // =================================================================
    // PHASE 5 — OBJECTIVE (MCQ) PARSING
    // =================================================================

    /**
     * Parse an objective question block.
     * Supports both inline: "...question (a) opt (b) opt"
     * and multiline:
     *   question text
     *   (a) option 1
     *   (b) option 2
     *
     * Returns: { type: 'objective', questionNumber, text, options: [{label, text}] }
     */
    function parseObjective(block) {
        const joined = block.lines.join(' ').trim();

        // Split at every "(letter) " marker to extract question + options
        const parts = joined.split(/(\([a-zA-Z]\)\s+)/);

        // Everything before the first "(a)" is the question stem
        const text = parts[0].trim();
        const options = [];

        for (let i = 1; i < parts.length; i += 2) {
            const marker = parts[i];                         // e.g. "(a) "
            const labelMatch = marker.match(/\(([a-zA-Z])\)/);
            const label = labelMatch ? labelMatch[1].toLowerCase() : '';
            const optText = ((parts[i + 1]) || '').trim();

            if (optText) {
                options.push({ label, text: optText });
            }
        }

        return {
            type: 'objective',
            questionNumber: block.num,
            text,
            options
        };
    }

    // =================================================================
    // PHASE 6 — THEORY HIERARCHY PARSING (stack-based)
    // =================================================================

    /**
     * Build a flat, display-ready text string from a hierarchy.
     * Used to populate q.text so the Tiptap editor can display the
     * full question without needing to read the children array.
     *
     * Example output:
     *   "Explain the following:\na. plagiarism\nb. GIGO"
     */
    function formatTheoryText(mainText, children) {
        const lines = [];
        if (mainText) lines.push(mainText);

        for (const child of children) {
            lines.push(`${child.label}. ${child.text}`);
            for (const grandchild of (child.children || [])) {
                lines.push(`   ${grandchild.label}. ${grandchild.text}`);
            }
        }

        return lines.join('\n');
    }

    /**
     * Parse a theory question block into a 3-level hierarchy.
     *
     * Algorithm (stack-based):
     *   - Lines before any L2/L3 marker → main question text (Level 1)
     *   - Lines starting with a single letter + "." → Level 2 child
     *   - Lines starting with a roman numeral + "." (when inside L2) → Level 3 grandchild
     *   - All other lines → appended to the current deepest context
     *
     * Ambiguity resolution:
     *   "i." is both a valid roman numeral (L3) and a valid letter (L2).
     *   Rule: if we are currently inside an L2 context, treat it as L3.
     *         Otherwise treat it as L2.
     *
     * False-positive prevention:
     *   Markers are only matched at the start of a line (after whitespace).
     *   Words like "vanilla." mid-sentence are never at line-start → safe.
     *
     * Returns: { type: 'theory', questionNumber, text, children }
     *   text     — full flat text (main + children formatted) for display
     *   children — [ { label, text, children: [ { label, text } ] } ]
     */
    function parseTheory(block) {
        const mainTextLines = [];
        const children = [];
        let currentL2 = null;   // The active Level 2 child node
        let currentL3 = null;   // The active Level 3 grandchild node

        for (const line of block.lines) {
            const trimmed = line.trim();

            // Skip blank lines within a block (they don't break structure)
            if (!trimmed) continue;

            const l3 = isLevel3Marker(line);
            const l2 = isLevel2Marker(line);
            const lp = isParenChildMarker(line);  // parenthesized: (a) text

            if (l3 && currentL2 !== null) {
                // ── Level 3 grandchild ──────────────────────────────────
                // Only enter L3 if we already have an L2 parent.
                // This resolves the "i." ambiguity: L3 only when nested.
                const parsed = parseMarkerLine(line);
                if (parsed) {
                    currentL3 = { label: parsed.label, text: parsed.text, children: [] };
                    currentL2.children.push(currentL3);
                }

            } else if (l2) {
                // ── Level 2 child ────────────────────────────────────────
                // Every alphabetic marker at the start of a line opens a new L2.
                // Reset L3 context — grandchildren belong to their own L2.
                const parsed = parseMarkerLine(line);
                if (parsed) {
                    currentL2 = { label: parsed.label, text: parsed.text, children: [] };
                    currentL3 = null;
                    children.push(currentL2);
                }

            } else if (lp) {
                // ── Level 2 parenthesized child ───────────────────────────
                // "(a) text" / "(b) text" — used in THEORY sections when
                // teachers write MCQ-style markers inside theory questions.
                const parsed = parseParenMarkerLine(line);
                if (parsed) {
                    currentL2 = { label: parsed.label, text: parsed.text, children: [] };
                    currentL3 = null;
                    children.push(currentL2);
                }

            } else {
                // ── Continuation / unstructured text ─────────────────────
                // Attach to the deepest active node.
                if (currentL3) {
                    currentL3.text += ' ' + trimmed;
                } else if (currentL2) {
                    currentL2.text += ' ' + trimmed;
                } else {
                    // Still at main question level (no L2 encountered yet)
                    mainTextLines.push(trimmed);
                }
            }
        }

        // Clean up extra whitespace in all nodes
        const cleanText = (s) => s.replace(/\s+/g, ' ').trim();
        const mainText = cleanText(mainTextLines.join(' '));

        // Recursively clean all node texts
        for (const child of children) {
            child.text = cleanText(child.text);
            for (const gc of (child.children || [])) {
                gc.text = cleanText(gc.text);
            }
        }

        // Build the flat display text (for q.text / Tiptap auto-populate)
        const displayText = formatTheoryText(mainText, children);

        return {
            type: 'theory',
            questionNumber: block.num,
            text: displayText,       // full formatted text for display
            _mainText: mainText,     // stem only (informational)
            children
        };
    }

    // =================================================================
    // PHASE 7 — POST-PARSE VALIDATION
    // =================================================================

    /**
     * Validate and repair the parsed question list.
     *
     * Rules:
     *   - Grandchildren cannot exist without a parent L2 child.
     *     (Parser prevents this by design, but we double-check.)
     *   - Theory questions with no text AND no children are discarded.
     */
    function validateQuestions(questions) {
        return questions.filter(q => {
            if (q.type === 'theory') {
                // Discard completely empty theory questions
                if (!q.text.trim() && (!q.children || q.children.length === 0)) {
                    return false;
                }
            }
            if (q.type === 'objective') {
                // Discard objectives with no text or no options
                if (!q.text.trim() || !q.options || q.options.length === 0) {
                    return false;
                }
            }
            return true;
        });
    }

    // =================================================================
    // AUTO-NUMBERING (handles mixed numbered/unnumbered content)
    // =================================================================

    /**
     * TRUE if the paragraph starts with a sub-question marker that should
     * be attached to the previous main question, NOT auto-numbered.
     *
     * Matches:
     *   "a. text", "b. text"         — alphabetic child
     *   "i. text", "ii. text"        — roman numeral grandchild
     *   "(a) text", "(b) text"       — parenthesized child
     *   Combined markers like "1a.", "1(a)", "1.a", "1 a." are already
     *   expanded by expandCombinedMarkers before this runs.
     */
    function isSubQuestionMarker(text) {
        const t = text.trim();
        // Alphabetic or roman numeral: "a. ", "b. ", "i. ", "ii. ", "iv. "
        if (/^[a-zA-Z]{1,4}\.\s+/.test(t)) return true;
        // Parenthesized: "(a) ", "(b) ", "(i) "
        if (/^\([a-zA-Z]{1,4}\)\s+/.test(t)) return true;
        return false;
    }

    /**
     * Split text into blank-line-separated paragraphs and assign a number
     * to any paragraph that doesn't already start with one.
     *
     * Sub-question markers (a. b. i. ii. (a) etc.) are NOT auto-numbered —
     * they are re-attached to the previous main question paragraph so the
     * block splitter groups them correctly. This handles editors (like Tiptap)
     * that insert blank lines between every line of pasted text.
     *
     * Numbering is sequential: it finds the highest existing number among
     * already-numbered paragraphs that appear before the current one, then
     * assigns the next integer.
     */
    function autoNumberParagraphs(txt) {
        const paragraphs = txt.split(/\n\n+/).map(p => p.trim()).filter(Boolean);
        if (paragraphs.length === 0) return txt;

        const numbered = [];
        let nextNum = 1;

        for (const p of paragraphs) {
            if (isMainQMarker(p)) {
                // Already numbered — keep as-is, update nextNum
                const existing = getMainQNumber(p);
                if (existing >= nextNum) nextNum = existing + 1;
                numbered.push(p);
            } else if (isSubQuestionMarker(p)) {
                // Sub-question marker — attach to the previous main question
                // instead of giving it its own number
                if (numbered.length > 0) {
                    numbered[numbered.length - 1] += '\n' + p;
                } else {
                    // No main question yet — treat as first question's content
                    numbered.push(`${nextNum}. ${p}`);
                    nextNum++;
                }
            } else {
                // Unnumbered paragraph — assign the next number
                numbered.push(`${nextNum}. ${p}`);
                nextNum++;
            }
        }

        return numbered.join('\n\n');
    }

    // =================================================================
    // MAIN ENTRY POINT
    // =================================================================

    /**
     * Parse raw bulk-import text into a structured question list.
     *
     * @param {string} rawText  - Raw pasted text from the import editor
     * @param {object} [opts]
     * @param {boolean} [opts.forceTheory=false] - If true, all questions
     *        are classified as theory regardless of content
     *
     * @returns {Array} Array of parsed question objects:
     *   Objective: { type:'objective', questionNumber, text, options:[{label,text}] }
     *   Theory:    { type:'theory',    questionNumber, text, children:[{label,text,children:[...]}] }
     *
     * The caller (examManager.js) is responsible for:
     *   - Assigning q.id via Utils.generateId()
     *   - Adding isCorrect:false and id to each option
     *   - Setting q.points, q.canvasJSON, q.canvasImage
     */
    function parse(rawText, opts) {
        opts = opts || {};

        // ── Step 1: Normalize ──────────────────────────────────────────
        let text = normalizeInput(rawText);
        text = normalizeMarkers(text);

        // ── Step 1b: Expand combined markers ─────────────────────────
        // "1a. text", "1(a) text", "1.a text", "1 a. text" etc. →
        // separate main-question line + "a. text" child line
        text = expandCombinedMarkers(text);

        // ── Step 2: Detect THEORY / SECTION B / SECTION C / etc. ─────
        // A header like "--- THEORY ---", "=== SECTION B ===", "SECTION B:",
        // or just "SECTION B" on its own line splits the text into two sections:
        // before = parse normally, after = force theory type.
        //
        // The header must be a line of its own. The old single regex let its
        // \s match line breaks and its [^\n]* take the line before, so the
        // last objective question above "THEORY" was swallowed into the
        // marker and silently dropped — and a question ENDING in the word
        // "theory" could be taken for the header.
        let forceTheorySection = '';
        {
            const lines = text.split('\n');
            const isHeader = (line) => {
                const core = line.replace(/^[\s\-=*#_]+|[\s\-=*#_:.]+$/g, '');
                return /^(?:SECTION\s+[A-Z\d]+(?:\s*[:.\-–—]?\s*THEORY(?:\s+QUESTIONS?)?)?|THEORY(?:\s+QUESTIONS?)?)$/i.test(core);
            };
            // Not the first line — same as before (a header needs text above it).
            const at = lines.findIndex((line, i) => i > 0 && isHeader(line));
            if (at > 0) {
                forceTheorySection = lines.slice(at + 1).join('\n');
                text = lines.slice(0, at).join('\n');
            }
        }

        // ── Step 2b: Auto-number unnumbered paragraphs ──────────────
        // Handles mixed content: some questions have numbers, some don't.
        // Each blank-line-separated paragraph that doesn't already start
        // with a numbered marker gets a number assigned.
        text = autoNumberParagraphs(text);
        if (forceTheorySection) {
            forceTheorySection = autoNumberParagraphs(forceTheorySection);
        }

        // ── Step 3: Split into question blocks ────────────────────────
        const normalBlocks = splitIntoBlocks(text);
        const theoryBlocks = forceTheorySection
            ? splitIntoBlocks(forceTheorySection)
            : [];

        // ── Step 4: Classify and parse each block ─────────────────────
        const parsed = [];

        for (const block of normalBlocks) {
            if (!opts.forceTheory) normalizeLetterOptions(block);
            if (opts.forceTheory) {
                parsed.push(parseTheory(block));
            } else if (isObjectiveBlock(block)) {
                parsed.push(parseObjective(block));
            } else {
                parsed.push(parseTheory(block));
            }
        }

        // Force-theory section: always theory regardless of content
        for (const block of theoryBlocks) {
            const q = parseTheory(block);
            parsed.push(q);
        }

        // ── Step 5: Validate ──────────────────────────────────────────
        return validateQuestions(parsed);
    }

    // =================================================================
    // PUBLIC API
    // =================================================================
    return { parse };

})();
