import { describe, expect, it } from 'vitest';
import {
  hasMrzTextLayer,
  ID1_ASPECT_MAX,
  ID1_ASPECT_MIN,
  isId1Geometry,
  screenPreview,
} from '../src/prescreen.js';

/** [T6-G3][TC-18 2][F-05] the pure rules of the pre-screen: ID-1 geometry and the MRZ text layer. Specimen strings only (ICAO 9303 samples). */
const TD3_1 = 'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<';
const TD3_2 = 'L898902C36UTO7408122F1204159ZE184226B<<<<<10';
const TD1 = [
  'I<UTOD231458907<<<<<<<<<<<<<<<',
  '7408122F1204159UTO<<<<<<<<<<<6',
  'ERIKSSON<<ANNA<MARIA<<<<<<<<<<',
];

describe('[F-05] ID-1 geometry: long edge over short edge in [1.52, 1.65], orientation-independent', () => {
  it('the band edges are inclusive and a hair outside is clear', () => {
    expect([ID1_ASPECT_MIN, ID1_ASPECT_MAX]).toEqual([1.52, 1.65]);
    expect(isId1Geometry(1520, 1000)).toBe(true);
    expect(isId1Geometry(1650, 1000)).toBe(true);
    expect(isId1Geometry(1519, 1000)).toBe(false);
    expect(isId1Geometry(1651, 1000)).toBe(false);
  });

  it('a card at any orientation: 1586x1000 landscape, 1000x1586 portrait', () => {
    expect(isId1Geometry(1586, 1000)).toBe(true);
    expect(isId1Geometry(1000, 1586)).toBe(true);
  });

  it('CONTROL: A4 landscape (1.414), A4 / Letter portrait (1.414 / 1.294) and a square are clear', () => {
    expect(isId1Geometry(1684, 1191)).toBe(false);
    expect(isId1Geometry(1191, 1684)).toBe(false);
    expect(isId1Geometry(1700, 2200)).toBe(false);
    expect(isId1Geometry(1000, 1000)).toBe(false);
  });

  it('KNOWN FALSE POSITIVES (documented): US-Legal 1.647 and a 1.6 photo crop are withheld for a glance', () => {
    expect(isId1Geometry(1700, 2800)).toBe(true);
    expect(isId1Geometry(1600, 1000)).toBe(true);
  });
});

describe('[F-05] MRZ in the text layer: two consecutive zone-shaped lines containing <<', () => {
  it('TD3 (2 lines) and TD1 (3 lines) are found, spaces inside a line ignored, CRLF tolerated', () => {
    expect(hasMrzTextLayer(`Name block\n${TD3_1}\n${TD3_2}\n`)).toBe(true);
    expect(hasMrzTextLayer(`${TD1.join('\r\n')}`)).toBe(true);
    expect(hasMrzTextLayer(`${TD3_1.slice(0, 20)} ${TD3_1.slice(20)}\n${TD3_2}`)).toBe(true);
  });

  it('CONTROLS: one line only, two lines separated by prose, lower case, too short, too long, and no << are not a zone', () => {
    expect(hasMrzTextLayer(TD3_1)).toBe(false);
    expect(hasMrzTextLayer(`${TD3_1}\nthis is a sentence\n${TD3_2}`)).toBe(false);
    expect(hasMrzTextLayer(`${TD3_1.toLowerCase()}\n${TD3_2.toLowerCase()}`)).toBe(false);
    expect(hasMrzTextLayer(`${TD3_1.slice(0, 27)}\n${TD3_2.slice(0, 27)}`)).toBe(false);
    expect(hasMrzTextLayer(`${TD3_1}XXXXXX\n${TD3_2}XXXXXX`)).toBe(false);
    expect(
      hasMrzTextLayer(`${'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'}\n${'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'}`),
    ).toBe(false);
    expect(hasMrzTextLayer('')).toBe(false);
  });
});

describe('[F-05] screenPreview: geometry first, then the text layer', () => {
  it('ID1_GEOMETRY wins over a clean text layer; MRZ_TEXT_LAYER on an A4 page; CLEAR otherwise; an image has no text layer', () => {
    expect(screenPreview(1586, 1000, null)).toBe('ID1_GEOMETRY');
    expect(screenPreview(1586, 1000, `${TD3_1}\n${TD3_2}`)).toBe('ID1_GEOMETRY');
    expect(screenPreview(1684, 1191, `${TD3_1}\n${TD3_2}`)).toBe('MRZ_TEXT_LAYER');
    expect(screenPreview(1684, 1191, 'Transcript of records')).toBe('CLEAR');
    expect(screenPreview(1684, 1191, null)).toBe('CLEAR');
  });
});
