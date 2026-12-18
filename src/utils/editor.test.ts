import { render } from '@testing-library/react';
import {
  ContentState,
  convertFromRaw,
  convertToRaw,
  EditorState,
  Modifier,
  RawDraftContentState,
  RichUtils,
  SelectionState,
} from 'draft-js';
import React from 'react';
import Editor from 'components/Editor/Editor';
import { colorStyleMap } from 'components/Editor/Controls/ColorPicker';
import {
  fontSizeStyleMap,
  fontStyleMap,
} from 'components/Editor/Controls/FontParamPicker';
import ActionCardForm from 'pages/Canvas/ActionCardForm';
import { createUpdateEditText } from 'pages/Canvas/store';
import { getCurrentColor } from './editor';

const buildRichTextFixture = (): {
  raw: RawDraftContentState;
  serialized: string;
} => {
  const baseContent = ContentState.createFromText(
    'Heading title\nQuoted line\nconst answer = 42;',
  );
  const blocks = baseContent.getBlocksAsArray();
  const [headingBlock, quoteBlock, codeBlock] = blocks;

  const selectFullBlock = (
    state: EditorState,
    blockKey: string,
    length: number,
  ): EditorState =>
    EditorState.forceSelection(
      state,
      SelectionState.createEmpty(blockKey).merge({
        anchorOffset: 0,
        focusOffset: length,
      }) as SelectionState,
    );

  const styledHeading = [
    'BOLD',
    'ITALIC',
    'UNDERLINE',
    '#b80000',
    'Montserrat',
    'x-large',
  ].reduce(
    (state, style) => RichUtils.toggleInlineStyle(state, style),
    RichUtils.toggleBlockType(
      selectFullBlock(
        EditorState.createWithContent(baseContent),
        headingBlock.getKey(),
        headingBlock.getLength(),
      ),
      'header-one',
    ),
  );

  const styledQuote = ['#1273de', 'BOLD'].reduce(
    (state, style) => RichUtils.toggleInlineStyle(state, style),
    RichUtils.toggleBlockType(
      selectFullBlock(
        styledHeading,
        quoteBlock.getKey(),
        quoteBlock.getLength(),
      ),
      'blockquote',
    ),
  );

  const styledAll = RichUtils.toggleInlineStyle(
    RichUtils.toggleBlockType(
      selectFullBlock(styledQuote, codeBlock.getKey(), codeBlock.getLength()),
      'code-block',
    ),
    'CODE',
  );

  const raw = convertToRaw(styledAll.getCurrentContent());
  return { raw, serialized: JSON.stringify(raw) };
};

describe('Draft.js serialization round trips', () => {
  it('preserves text, block types, and custom inline styles across raw JSON round trips', () => {
    const baseContent = ContentState.createFromText('Hello\nSecond block');
    const firstBlock = baseContent.getFirstBlock();
    const secondBlock = baseContent.getLastBlock();

    const selectFirstBlock = SelectionState.createEmpty(
      firstBlock.getKey(),
    ).merge({
      anchorOffset: 0,
      focusOffset: firstBlock.getLength(),
    }) as SelectionState;

    const styledFirst = [
      'BOLD',
      '#ff0000',
      '40px',
    ].reduce(
      (state, style) => RichUtils.toggleInlineStyle(state, style),
      EditorState.forceSelection(
        EditorState.createWithContent(baseContent),
        selectFirstBlock,
      ),
    );

    expect(getCurrentColor(styledFirst)).toBe('#ff0000');

    const selectSecondBlock = SelectionState.createEmpty(
      secondBlock.getKey(),
    ).merge({
      anchorOffset: 0,
      focusOffset: 0,
    }) as SelectionState;

    const withQuote = RichUtils.toggleBlockType(
      EditorState.forceSelection(styledFirst, selectSecondBlock),
      'blockquote',
    );

    const insertedContent = Modifier.replaceText(
      withQuote.getCurrentContent(),
      withQuote.getSelection(),
      '  ',
    );
    const edited = EditorState.push(
      withQuote,
      insertedContent,
      'insert-characters',
    );

    const raw = convertToRaw(edited.getCurrentContent());
    const serialized = JSON.stringify(raw);
    const restoredContent = convertFromRaw(JSON.parse(serialized));
    const restored = EditorState.createWithContent(restoredContent);

    expect(restoredContent.getPlainText()).toBe('Hello\n  Second block');
    expect(restoredContent.getBlockMap().size).toBe(2);
    expect(restoredContent.getFirstBlock().getType()).toBe('unstyled');
    expect(restoredContent.getLastBlock().getType()).toBe('blockquote');
    expect(convertToRaw(restored.getCurrentContent())).toEqual(raw);

    const restoredFirstSelection = SelectionState.createEmpty(
      restoredContent.getFirstBlock().getKey(),
    ).merge({
      anchorOffset: 0,
      focusOffset: 1,
    }) as SelectionState;
    const restoredAtStart = EditorState.forceSelection(
      restored,
      restoredFirstSelection,
    );

    expect(getCurrentColor(restoredAtStart)).toBe('#ff0000');
    expect(restoredAtStart.getCurrentInlineStyle().has('BOLD')).toBe(true);
    expect(restoredAtStart.getCurrentInlineStyle().has('40px')).toBe(true);
  });

  it('defaults getCurrentColor to #000 when no color inline style is active', () => {
    const state = EditorState.createWithContent(
      ContentState.createFromText('Plain text'),
    );

    expect(getCurrentColor(state)).toBe('#000');
  });

  it('round-trips full inline styles and block types through RawDraftContentState JSON', () => {
    expect(colorStyleMap['#b80000']).toEqual({ color: '#b80000' });
    expect(fontStyleMap.Montserrat).toEqual({ fontFamily: 'Montserrat' });
    expect(fontSizeStyleMap['x-large']).toEqual({ fontSize: 'x-large' });

    const { raw, serialized } = buildRichTextFixture();
    const parsed: RawDraftContentState = JSON.parse(serialized);
    const restoredContent = convertFromRaw(parsed);
    const restored = EditorState.createWithContent(restoredContent);

    expect(convertToRaw(restored.getCurrentContent())).toEqual(raw);

    const restoredBlocks = restoredContent.getBlocksAsArray();
    expect(restoredBlocks.map(block => block.getType())).toEqual([
      'header-one',
      'blockquote',
      'code-block',
    ]);
    expect(restoredBlocks.map(block => block.getText())).toEqual([
      'Heading title',
      'Quoted line',
      'const answer = 42;',
    ]);

    const headingAtStart = EditorState.forceSelection(
      restored,
      SelectionState.createEmpty(restoredBlocks[0].getKey()).merge({
        anchorOffset: 0,
        focusOffset: 1,
      }) as SelectionState,
    );
    const headingStyles = headingAtStart.getCurrentInlineStyle();
    expect(headingStyles.has('BOLD')).toBe(true);
    expect(headingStyles.has('ITALIC')).toBe(true);
    expect(headingStyles.has('UNDERLINE')).toBe(true);
    expect(headingStyles.has('#b80000')).toBe(true);
    expect(headingStyles.has('Montserrat')).toBe(true);
    expect(headingStyles.has('x-large')).toBe(true);
    expect(getCurrentColor(headingAtStart)).toBe('#b80000');

    const quoteAtStart = EditorState.forceSelection(
      restored,
      SelectionState.createEmpty(restoredBlocks[1].getKey()).merge({
        anchorOffset: 0,
        focusOffset: 1,
      }) as SelectionState,
    );
    expect(quoteAtStart.getCurrentInlineStyle().has('BOLD')).toBe(true);
    expect(getCurrentColor(quoteAtStart)).toBe('#1273de');
  });

  it('renders restored EditorState in <Editor> with blockquote class and custom inline CSS', () => {
    const { serialized } = buildRichTextFixture();
    const restored = EditorState.createWithContent(
      convertFromRaw(JSON.parse(serialized)),
    );

    const { container, getByText } = render(
      React.createElement(Editor, {
        editorState: restored,
        setEditorState: jest.fn(),
      }),
    );

    const headingText = getByText('Heading title');
    const quoteText = getByText('Quoted line');
    const codeText = getByText('const answer = 42;');

    expect(headingText).toBeInTheDocument();
    expect(quoteText).toBeInTheDocument();
    expect(codeText).toBeInTheDocument();

    const blockquoteEl = container.querySelector('.RichEditor-blockquote');
    expect(blockquoteEl).not.toBeNull();
    expect(blockquoteEl).toHaveTextContent('Quoted line');
    expect(container.querySelector('h1')).toHaveTextContent('Heading title');
    expect(container.querySelector('pre')).toHaveTextContent(
      'const answer = 42;',
    );

    const styledHeadingSpan = headingText.closest('span[style]') as HTMLElement;
    expect(styledHeadingSpan).not.toBeNull();
    expect(styledHeadingSpan.style.fontWeight).toBe('bold');
    expect(styledHeadingSpan.style.fontStyle).toBe('italic');
    expect(styledHeadingSpan.style.textDecoration).toBe('underline');
    expect(styledHeadingSpan.style.color).toBe('rgb(184, 0, 0)');
    expect(styledHeadingSpan.style.fontFamily).toBe('Montserrat');
    expect(styledHeadingSpan.style.fontSize).toBe('x-large');
  });

  it('extracts plain-text preview from RawDraftContentState for ActionCardForm', () => {
    const { serialized } = buildRichTextFixture();
    const parsed: RawDraftContentState = JSON.parse(serialized);
    const expectedPreview = 'Heading title\nQuoted line\nconst answer = 42;';

    expect(convertFromRaw(parsed).getPlainText()).toBe(expectedPreview);

    const action = createUpdateEditText({
      id: 'text-block-1',
      block: { editorState: parsed },
    });

    const { container } = render(
      React.createElement(ActionCardForm, {
        isAuthor: false,
        onSubmit: jest.fn(),
        initialValues: { duration: 1000 },
        action,
      }),
    );

    const previewField = container.querySelector(
      'textarea[name="editorState"]',
    ) as HTMLTextAreaElement;
    expect(previewField).not.toBeNull();
    expect(previewField.value).toBe(expectedPreview);
  });
});
