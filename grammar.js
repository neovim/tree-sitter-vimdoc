// https://tree-sitter.github.io/tree-sitter/creating-parsers#conflicting-tokens
// - Match Specificity: Tree-sitter will prefer a token that is specified in
//   the grammar as a String instead of a RegExp.
// - Rule Order: Tree-sitter will prefer the token that appears earlier in the
//   grammar.
//
// https://github.com/nvim-treesitter/nvim-treesitter/wiki/Parser-Development
// - Visibility: Prefer JS regex (/\n/) over literals ('\n') unless it should be
//   exposed to queries as an anonymous node.
// - Rules starting with underscore are hidden in the syntax tree.

/// <reference types="tree-sitter-cli/dsl" />
// @ts-check

export default grammar({
  name: 'vimdoc',

  // Whitespace (incl. newlines) is never part of a node (except inside `code`, which is verbatim).
  // src/scanner.c decides where it is significant (end of line/block/listitem, codeblocks, …).
  extras: () => [/[ \t\r\n]/],

  externals: ($) => [
    // Zero-width, placed before any whitespace.
    $._eol,
    $._block_end,         // Blank line, EOF, modeline ahead, or after "<".
    $._item_end,          // Same, or the next listitem is not nested.
    // Start of line.
    $.prefix,
    $._h1_delimiter,
    $._h2_delimiter,
    $._h3_name,
    // Codeblock.
    $._code_open,         // ">" or ">lang" at EOL.
    $.code,               // Verbatim lines, incl. indentation.
    $._code_close,        // "<" at column 1 after code.
    $._tilde,             // "~" at EOL.
    // Opening delimiters. Only matched if the closing one follows.
    $._tag_open,
    $._heading_tag_open,  // Only tags up to EOL, after a tab or 2+ spaces.
    $._taglink_open,
    $._codespan_open,
    $._argument_open,
    $._optional_open,
    $._optionlink_open,
    $._error_sentinel,
  ],

  rules: {
    // Section: block starting with a heading, plus everything up to the next heading of the same or
    // higher level. _level<n> is what can follow in a section of level n-1.
    help_file: ($) => repeat($._level1),
    _level1: ($) => choice(alias($._section1, $.section), $._level2),
    _level2: ($) => choice(alias($._section2, $.section), $._level3),
    _level3: ($) => choice(alias($._section3, $.section), $._level4),
    _level4: ($) => choice($.block, $.modeline),
    _section1: ($) => prec.right(seq(alias($._block1, $.block), repeat($._level2))),
    _section2: ($) => prec.right(seq(alias($._block2, $.block), repeat($._level3))),
    _section3: ($) => prec.right(seq(alias($._block3, $.block), repeat($._level4))),
    _block1: ($) => seq(alias($._line1, $.line), optional($._lines), $._end),
    _block2: ($) => seq(alias($._line2, $.line), optional($._lines), $._end),
    _block3: ($) => seq(alias($._line3, $.line), optional($._lines), $._end),
    _line1: ($) => seq($.h1, $._eol),
    _line2: ($) => seq($.h2, $._eol),
    _line3: ($) => seq($.h3, $._eol),

    // Defined before `block`, otherwise node-types.json says that its children are optional.
    _lines: ($) => choice(
      seq(repeat1($.line), repeat($.line_li)),
      repeat1($.line_li),
    ),
    block: ($) => seq($._lines, $._end),
    // Blank line, EOF, modeline, or after the "<" that terminates a codeblock.
    _end: ($) => seq(optional(alias($._code_close, '<')), $._block_end),
    modeline: () => /vim:[^\r\n]+/,

    // Lines.
    line: ($) => choice(
      seq(choice($._content, $.h4, $.column_heading), $._eol),
      seq(optional($._content), $.codeblock),
    ),
    // Nested by indentation.
    line_li: ($) => seq(
      $.prefix,
      optional(alias($._content, $.line)),
      choice($._eol, $.codeblock),
      repeat(choice($.line, $.line_li, alias($._code_close, '<'))),
      $._item_end,
    ),
    _content: ($) => choice($._tags, $._text),
    _tags: ($) => repeat1($.tag),
    _text: ($) => seq(optional($._tags), $._inline, repeat($._atom)),
    codeblock: ($) => seq(alias($._code_open, '>'), optional($.language), optional($.code)),
    language: () => token.immediate(/[a-z0-9]+/),

    // Headings.
    // Ruler, followed by a line with the title.
    h1: ($) => seq(alias($._h1_delimiter, $.delimiter), $._title),
    h2: ($) => seq(alias($._h2_delimiter, $.delimiter), $._title),
    // UPPERCASE NAME at column 1.
    h3: ($) => seq(alias($._h3_name, $.heading), repeat($._atom)),
    // Line ending with right-aligned tags.
    h4: ($) => seq(alias($._text, $.heading), alias($._heading_tag, $.tag), repeat($.tag)),
    // Line ending with "~".
    column_heading: ($) => seq(alias($._content, $.heading), alias($._tilde, $.delimiter)),
    // Tags before the title belong to `heading`; tags after it don't.
    _title: ($) => seq(alias($._name, $.heading), repeat($._atom)),
    _name: ($) => prec.right(choice(
      seq($._tags, repeat($._inline)),
      repeat1($._inline),
    )),

    // Inline.
    _atom: ($) => choice($.tag, $._inline),
    _inline: ($) => choice(
      $.word, $.taglink, $.optionlink, $.codespan, $.argument, $.optional,
      $.keycode, $.url, $.note),
    // Leading punctuation is a separate word, so that it does not hide a following node: "|a|/|b|".
    word: () => choice(token(prec(-1, /[^.,(\[~ \t\r\n]+/)), /[.,()\[\]~>\/]/),
    tag: ($) => span($, $._tag_open, '*', /[^*]+/),
    _heading_tag: ($) => span($, $._heading_tag_open, '*', /[^*]+/),
    taglink: ($) => span($, $._taglink_open, '|', /[^|]+/),
    optionlink: ($) => span($, $._optionlink_open, "'", /[^']+/),
    codespan: ($) => span($, $._codespan_open, '`', /[^`]+/),
    argument: ($) => seq(
      span($, $._argument_open, '{', /[^}]+/, '}'),
      optional(token.immediate('?')),
    ),
    optional: ($) => span($, $._optional_open, '[', /[^\]]+/, ']'),
    // Excludes trailing punctuation, and "]" anywhere (for markdown hyperlinks).
    url: ($) => field('text', alias(/https?:\/\/[^\] \t\r\n]*[^)\].,:~ \t\r\n]/, $.word)),
    note: () => choice('Note:', 'NOTE:', 'Notes:', 'Warning:', 'WARNING:',
      'Deprecated:', 'DEPRECATED:'),
    keycode: () => choice(
      /<[-a-zA-Z0-9_]+>/, /<[SCMAD]-.>/, /(CTRL|CTRL-SHIFT|META|ALT)-./,
      /CTRL-(Break|PageUp|PageDown|Insert|Del)/, 'CTRL-{char}',
    ),
  },
});

/** Delimited text. The scanner only matches `open` if `close` follows, so `text` can be lax. */
function span($, open, delim, text, close = delim) {
  return seq(
    alias(open, delim),
    field('text', alias(token.immediate(text), $.word)),
    token.immediate(close),
  );
}
