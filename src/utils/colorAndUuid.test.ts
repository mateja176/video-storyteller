import { createMuiTheme } from '@material-ui/core';
import color from 'color';
import { createAddImage, Image, images, initialImages } from 'store/slices/images';
import { v4 } from 'uuid';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RESOURCE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

describe('uuid v4 generation', () => {
  test('generates unique RFC 4122 v4 IDs matching backend RESOURCE_ID_REGEX in jsdom', () => {
    const generatedIds = Array.from({ length: 20 }, () => v4());

    expect(new Set(generatedIds).size).toBe(generatedIds.length);
    generatedIds.forEach((id) => {
      expect(id).toMatch(UUID_V4_REGEX);
      expect(id).toMatch(RESOURCE_ID_REGEX);
    });
  });

  test('createAddImage assigns unique valid UUID v4 IDs', () => {
    const sampleImage: Image = {
      dataUrl: 'data:image/png;base64,AAAA',
      name: 'frame.png',
      uploadStatus: 'not started',
      verificationStatus: 'not started',
    };

    const firstAction = createAddImage(sampleImage);
    const secondAction = createAddImage({ ...sampleImage, name: 'frame-2.png' });

    expect(firstAction.payload.id).toMatch(UUID_V4_REGEX);
    expect(firstAction.payload.id).toMatch(RESOURCE_ID_REGEX);
    expect(secondAction.payload.id).toMatch(UUID_V4_REGEX);
    expect(secondAction.payload.id).toMatch(RESOURCE_ID_REGEX);
    expect(secondAction.payload.id).not.toBe(firstAction.payload.id);

    const nextState = [firstAction, secondAction].reduce(images, initialImages);

    expect(nextState.ids).toEqual([
      firstAction.payload.id,
      secondAction.payload.id,
    ]);
    expect(nextState.entities[firstAction.payload.id].name).toBe('frame.png');
    expect(nextState.entities[secondAction.payload.id].name).toBe(
      'frame-2.png',
    );
  });
});

describe('color alpha rendering', () => {
  test('renders MUI theme hex primary.light at alpha 0.5 identically', () => {
    const theme = createMuiTheme();

    expect(color('#7986cb').alpha(0.5).toString()).toBe(
      'rgba(121, 134, 203, 0.5)',
    );
    expect(color(theme.palette.primary.light).alpha(0.5).toString()).toBe(
      'rgba(121, 134, 203, 0.5)',
    );
  });

  test.each([
    ['green', '0, 128, 0'],
    ['red', '255, 0, 0'],
    ['yellow', '255, 255, 0'],
    ['pink', '255, 192, 203'],
    ['purple', '128, 0, 128'],
    ['orange', '255, 165, 0'],
    ['blue', '0, 0, 255'],
    ['gray', '128, 128, 128'],
    ['brown', '165, 42, 42'],
    ['black', '0, 0, 0'],
  ])(
    'renders DevTools keyword %s at alpha 0.4 and 0.2 identically',
    (keyword, rgb) => {
      expect(color(keyword).alpha(0.4).toString()).toBe(`rgba(${rgb}, 0.4)`);
      expect(color(keyword).alpha(0.2).toString()).toBe(`rgba(${rgb}, 0.2)`);
    },
  );
});
