import {
  ContentState,
  convertFromRaw,
  convertToRaw,
  EditorState,
  Modifier,
  RichUtils,
  SelectionState,
} from 'draft-js';
import { getCurrentColor } from './editor';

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
});
