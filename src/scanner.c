#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

#include <string.h>

// Same order as `externals` in grammar.js. Tokens before TILDE can be followed by a line start.
enum TokenType {
    EOL, BLOCK_END, ITEM_END,
    PREFIX, H1_DELIMITER, H2_DELIMITER, H3_NAME,
    CODE_OPEN, CODE, CODE_CLOSE,
    TILDE,
    TAG_OPEN, HEADING_TAG_OPEN, TAGLINK_OPEN, CODESPAN_OPEN,
    ARGUMENT_OPEN, OPTIONAL_OPEN, OPTIONLINK_OPEN,
    ERROR_SENTINEL,
};

#define BULLET 0x2022
#define MAX_DEPTH 64

typedef struct {
    uint8_t last;                // Last token, except ITEM_END.
    uint8_t depth;               // Number of open listitems, and their indents.
    uint8_t indents[MAX_DEPTH];
} Scanner;

static inline void advance(TSLexer *l) { l->advance(l, false); }
static inline bool is_blank(int32_t c) { return c == ' ' || c == '\t'; }
static inline bool is_digit(int32_t c) { return c >= '0' && c <= '9'; }
static inline bool is_upper(int32_t c) { return c >= 'A' && c <= 'Z'; }
static inline bool is_lower(int32_t c) { return c >= 'a' && c <= 'z'; }
static inline bool at_eol(TSLexer *l) {
    return l->lookahead == '\n' || l->lookahead == '\r' || l->eof(l);
}

static inline void newline(TSLexer *l) {
    if (l->lookahead == '\r') { advance(l); }
    if (l->lookahead == '\n') { advance(l); }
}

static inline bool emit(TSLexer *l, enum TokenType type) {
    l->result_symbol = (TSSymbol)type;
    return true;
}

/// Is there text after any blanks on this line?
static bool text_ahead(TSLexer *l) {
    while (is_blank(l->lookahead)) { advance(l); }
    return !at_eol(l);
}

/// "vim:…"
static bool is_modeline(TSLexer *l) {
    for (const char *p = "vim:"; *p; p++) {
        if (l->lookahead != *p) { return false; }
        advance(l);
    }
    return !at_eol(l);
}

/// Listitem marker ("-", "•", "1."), if a space and text follow. If the item is not nested in the
/// current one, that one ends first.
static bool scan_item(Scanner *s, TSLexer *l, unsigned indent) {
    const bool nested = s->depth == 0
        || (indent > s->indents[s->depth - 1] && s->depth < MAX_DEPTH);
    if (is_digit(l->lookahead)) {
        for (int n = 0; n < 3 && is_digit(l->lookahead); n++) { advance(l); }
        if (l->lookahead != '.') { return false; }
    } else if (l->lookahead != '-' && l->lookahead != BULLET) {
        return false;
    }
    advance(l);
    if (nested) { l->mark_end(l); }
    if (l->lookahead != ' ' || !text_ahead(l)) { return false; }
    if (nested) {
        s->indents[s->depth++] = (uint8_t)indent;
        return emit(l, PREFIX);
    }
    s->last = EOL;  // The list continues, even after "<".
    return emit(l, ITEM_END);
}

/// "=====" or "-----" (12+) from column 1, if the next line has text.
static bool scan_ruler(TSLexer *l, int32_t c) {
    while (l->lookahead == c) { advance(l); }
    l->mark_end(l);
    if (l->get_column(l) < 12 || text_ahead(l)) { return false; }
    newline(l);
    return text_ahead(l) && emit(l, c == '=' ? H1_DELIMITER : H2_DELIMITER);
}

/// UPPERCASE NAME, up to EOL or "*". Not a keycode ("CTRL-X").
/// scan_item() may have read a leading "1.".
static bool scan_h3(TSLexer *l) {
    unsigned n = 0;
    while (n < 5 && l->lookahead == "CTRL-"[n]) { advance(l); n++; }
    if (n == 5) { return false; }
    l->mark_end(l);
    bool upper = n > 0;
    for (int32_t prev = 0; !at_eol(l) && !(l->lookahead == '*' && is_blank(prev));) {
        const int32_t c = prev = l->lookahead;
        if (is_upper(c) || is_digit(c)) {
            upper = upper || is_upper(c);
            n++;
        } else if (!is_blank(c) && (c > '_' || !strchr("-.,()_'?", c))) {
            return false;
        }
        advance(l);
        if (!is_blank(c)) { l->mark_end(l); }
    }
    return upper && n > 1 && emit(l, H3_NAME);
}

/// Codeblock: blank or indented lines, up to the last one with text (incl. its newline, which
/// injected parsers may need).
static bool scan_code(TSLexer *l) {
    do {
        const bool text = text_ahead(l);
        while (!at_eol(l)) { advance(l); }
        newline(l);
        if (text) { l->mark_end(l); }
    } while (!l->eof(l) && (is_blank(l->lookahead) || at_eol(l)));
    return emit(l, CODE);
}

/// After an opening delimiter: does `close` follow, with text but none of `exclude` in between?
static bool closes(TSLexer *l, int32_t close, const char *exclude) {
    if (l->lookahead == close) { return false; }
    for (; l->lookahead != close; advance(l)) {
        if (at_eol(l) || l->lookahead == '\t') { return false; }
        for (const char *p = exclude; *p; p++) {
            if (l->lookahead == *p) { return false; }
        }
    }
    advance(l);
    return true;
}

/// Same for "*tag*", which must be followed by whitespace.
static bool closes_tag(TSLexer *l) {
    return closes(l, '*', " |") && (is_blank(l->lookahead) || at_eol(l));
}

/// Same for "'option'" and "'t_xx'".
static bool closes_option(TSLexer *l) {
    unsigned n = 0;
    for (; is_lower(l->lookahead); n++) { advance(l); }
    if (n == 1 && l->lookahead == '_') {
        for (; n < 4 && !at_eol(l); n++) { advance(l); }
    }
    return n > 1 && l->lookahead == '\'';
}

static bool scan(Scanner *s, TSLexer *l, const bool *valid) {
    if (valid[ERROR_SENTINEL]) { return false; }

    l->mark_end(l);  // EOL and *_END are zero-width, placed before any whitespace.

    // Skip whitespace. `code` includes its indent.
    // (Not at column 0 after an inline token; avoid get_column(), which may rescan the line.)
    unsigned indent = s->last < TILDE ? l->get_column(l) : 1, newlines = indent == 0;
    int32_t prev = indent == 0 ? ' ' : 0;
    bool gap = false;  // Tab or 2+ spaces.
    while (is_blank(l->lookahead) || at_eol(l)) {
        if (valid[EOL] && at_eol(l)) { return emit(l, EOL); }
        if (l->eof(l)) { break; }
        const int32_t c = l->lookahead;
        gap = gap || c == '\t' || prev == ' ';
        if (c == '\n') { newlines++; indent = 0; }
        if (c == ' ') { indent++; }
        if (c == '\t') { indent = (indent | 7) + 1; }
        prev = c == '\t' ? c : ' ';
        l->advance(l, c == '\n' || !valid[CODE]);
    }

    const int32_t c = l->lookahead;
    if (valid[CODE] && newlines > 0 && indent > 0 && !l->eof(l)) { return scan_code(l); }

    // "<" at column 1 terminates a codeblock.
    if (c == '<' && indent == 0 && valid[CODE_CLOSE] && (s->last == CODE || s->last == CODE_OPEN)) {
        advance(l);
        l->mark_end(l);
        return emit(l, CODE_CLOSE);
    }

    // Blank line, EOF, modeline, or "<" (unless a listitem continues after it) ends a block.
    const enum TokenType end = valid[ITEM_END] ? ITEM_END : BLOCK_END;
    if (valid[end]) {
        if (newlines > 1 || l->eof(l)) { return emit(l, end); }
        if (s->last == CODE_CLOSE && (s->depth == 0 || indent == 0)) {
            return (s->depth > 0 && scan_item(s, l, indent)) || emit(l, end);
        }
        if (newlines > 0 && c == 'v') { return is_modeline(l) && emit(l, end); }
    }

    if (valid[PREFIX] && scan_item(s, l, indent)) { return true; }
    if (valid[H1_DELIMITER] && indent == 0) {
        if (c == '=' || c == '-') { return scan_ruler(l, c); }
        if (is_upper(c) || is_digit(c) || c == '.') {
            return !is_blank(l->lookahead) && scan_h3(l);  // "1.2 FOO", but not "0 CTRL-D".
        }
    }

    // Inline: the token is one char, if the rest matches.
    advance(l);
    l->mark_end(l);
    switch (c) {
        case '|': return closes(l, '|', " ") && emit(l, TAGLINK_OPEN);
        case '`': return closes(l, '`', "") && emit(l, CODESPAN_OPEN);
        case '{': return closes(l, '}', " {") && emit(l, ARGUMENT_OPEN);
        case '[': return closes(l, ']', " {[") && emit(l, OPTIONAL_OPEN);
        case '\'': return closes_option(l) && emit(l, OPTIONLINK_OPEN);
        case '~': return valid[TILDE] && at_eol(l) && emit(l, TILDE);
        case '>':
            while (is_lower(l->lookahead) || is_digit(l->lookahead)) { advance(l); }
            return valid[CODE_OPEN] && prev == ' ' && at_eol(l) && emit(l, CODE_OPEN);
        case '*':
            if (!prev || !closes_tag(l)) { return false; }
            if (!gap || !valid[HEADING_TAG_OPEN]) { return emit(l, TAG_OPEN); }
            while (text_ahead(l)) {  // Only tags up to EOL?
                const bool star = l->lookahead == '*';
                advance(l);
                if (!star || !closes_tag(l)) { return emit(l, TAG_OPEN); }
            }
            return emit(l, HEADING_TAG_OPEN);
        default: return false;
    }
}

void *tree_sitter_vimdoc_external_scanner_create(void) { return ts_calloc(1, sizeof(Scanner)); }
void tree_sitter_vimdoc_external_scanner_destroy(void *p) { ts_free(p); }

unsigned tree_sitter_vimdoc_external_scanner_serialize(void *p, char *buf) {
    const unsigned n = 2 + ((Scanner *)p)->depth;
    memcpy(buf, p, n);
    return n;
}

void tree_sitter_vimdoc_external_scanner_deserialize(void *p, const char *buf, unsigned n) {
    *(Scanner *)p = (Scanner){0};
    if (n > 0) { memcpy(p, buf, n); }
}

bool tree_sitter_vimdoc_external_scanner_scan(void *p, TSLexer *l, const bool *valid) {
    Scanner *s = p;
    if (!scan(s, l, valid)) { return false; }
    if (l->result_symbol != ITEM_END) {
        s->last = (uint8_t)l->result_symbol;
    } else if (s->depth > 0) {
        s->depth--;
    }
    return true;
}
