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

const WS = ' \\t\\r\\n';
const re = (s) => new RegExp(s.replaceAll('WS', WS));

module.exports = grammar({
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
    // Section: heading block, plus everything up to the next heading of the same or higher level.
    help_file: ($) => repeat(choice($._plain, ...sections($, 1))),
    _plain: ($) => choice($.block, $.modeline),
    ...Object.fromEntries([1, 2, 3].flatMap((n) => [
      [`_section${n}`, ($) => prec.right(seq(
        alias($[`_block${n}`], $.block),
        repeat(choice($._plain, ...sections($, n + 1))),
      ))],
      [`_block${n}`, ($) => seq(
        alias($[`_line${n}`], $.line),
        repeat($.line),
        repeat($.line_li),
        $._end,
      )],
      [`_line${n}`, ($) => seq($[`h${n}`], $._eol)],
    ])),
    // `block` and `line` starting with h1/h2/h3 are separate rules, so that they can start a
    // section.
    // End of block: blank line, EOF, modeline, or after the "<" that terminates a codeblock.
    _end: ($) => seq(optional(alias($._code_close, '<')), $._block_end),
    modeline: () => token(prec(1, /vim:[^\r\n]+/)),

    block: ($) => seq(
      choice(
        seq(repeat1($.line), repeat($.line_li)),
        repeat1($.line_li),
      ),
      $._end,
    ),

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
    _title: ($) => choice(
      alias($._tags, $.heading),
      seq(alias($._name, $.heading), optional(seq($.tag, repeat($._atom)))),
    ),
    _name: ($) => seq(optional($._tags), repeat1($._inline)),

    // Inline.
    _atom: ($) => choice($.tag, $._inline),
    _inline: ($) => choice(
      $.word, $.taglink, $.optionlink, $.codespan, $.argument, $.optional,
      $.keycode, $.url, $.note),
    // Some punctuation is always (and "/", ")", … only at the start) a separate word.
    word: () => choice(token(prec(-1, re('[^.,(\\[~WS]+'))), /[.,()\[\]~>\/]/),
    tag: ($) => span($._tag_open, '*', re('[^*WS]+'), $),
    _heading_tag: ($) => span($._heading_tag_open, '*', re('[^*WS]+'), $),
    taglink: ($) => span($._taglink_open, '|', re('[^|WS]+'), $),
    optionlink: ($) => span($._optionlink_open, "'", re("[^'WS]+"), $),
    codespan: ($) => span($._codespan_open, '`', /[^`\t\r\n]+/, $),
    argument: ($) => seq(span($._argument_open, '{', re('[^}WS]+'), $, '}'),
      optional(token.immediate('?'))),
    optional: ($) => span($._optional_open, '[', re('[^\\]WS]+'), $, ']'),
    // Excludes trailing punctuation, and "]" anywhere (for markdown hyperlinks).
    url: ($) => field('text', alias(re('https?:\\/\\/[^\\]WS]*[^)\\].,:~WS]'), $.word)),
    note: () => choice('Note:', 'NOTE:', 'Notes:', 'Warning:', 'WARNING:',
      'Deprecated', 'DEPRECATED:'),
    keycode: () => choice(
      /<[-a-zA-Z0-9_]+>/, /<[SCMAD]-.>/,
      /CTRL-./, /CTRL-SHIFT-./, /CTRL-(Break|PageUp|PageDown|Insert|Del)/, 'CTRL-{char}',
      /META-./, /ALT-./,
    ),
  },
});

/** Sections of level `n` or deeper. */
function sections($, n) {
  return [1, 2, 3].filter((i) => i >= n).map((i) => alias($[`_section${i}`], $.section));
}

/** Delimited text; `open` is an external token. */
function span(open, delim, text, $, close = delim) {
  return seq(
    alias(open, delim),
    field('text', alias(token.immediate(text), $.word)),
    token.immediate(close),
  );
}
