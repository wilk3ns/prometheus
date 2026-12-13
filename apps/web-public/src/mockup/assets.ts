// The mockup's images (vault mockup/assets @ 48798e0), optimised for delivery: photos as AVIF + WebP at 1x/2x of their rendered size,
// heavy university marks (embedded rasters or > 20 KB) as WebP at 96 px tall, light SVG marks byte-copied. Same images, same crops.
import bme from '../assets/universities/bme.webp?url';
import bogazici from '../assets/universities/bogazici.svg?url';
import bologna from '../assets/universities/bologna.webp?url';
import debrecen from '../assets/universities/debrecen.webp?url';
import elte from '../assets/universities/elte.webp?url';
import itu from '../assets/universities/itu.webp?url';
import jagiellonian from '../assets/universities/jagiellonian.svg?url';
import lmu from '../assets/universities/lmu.svg?url';
import metu from '../assets/universities/metu.svg?url';
import padova from '../assets/universities/padova.webp?url';
import polimi from '../assets/universities/polimi.svg?url';
import polito from '../assets/universities/polito.webp?url';
import pw from '../assets/universities/pw.svg?url';
import rwth from '../assets/universities/rwth.svg?url';
import sapienza from '../assets/universities/sapienza.webp?url';
import tuberlin from '../assets/universities/tuberlin.svg?url';
import tum from '../assets/universities/tum.svg?url';
import warsaw from '../assets/universities/warsaw.webp?url';
import campus292avif from '../assets/photos/campus-student-292.avif?url';
import campus292webp from '../assets/photos/campus-student-292.webp?url';
import campus584avif from '../assets/photos/campus-student-584.avif?url';
import campus584webp from '../assets/photos/campus-student-584.webp?url';
import europe768avif from '../assets/photos/europe-campus-768.avif?url';
import europe768webp from '../assets/photos/europe-campus-768.webp?url';
import europe1440avif from '../assets/photos/europe-campus-1440.avif?url';
import europe1440webp from '../assets/photos/europe-campus-1440.webp?url';
import hero412avif from '../assets/photos/hero-student-412.avif?url';
import hero412webp from '../assets/photos/hero-student-412.webp?url';
import hero824avif from '../assets/photos/hero-student-824.avif?url';
import hero824webp from '../assets/photos/hero-student-824.webp?url';

/** University marks by the mockup's file stem (copy.ts reduces `./assets/universities/<stem>.svg` to `<stem>`). */
export const UNI_LOGOS: Readonly<Record<string, string>> = {
  bme,
  bogazici,
  bologna,
  debrecen,
  elte,
  itu,
  jagiellonian,
  lmu,
  metu,
  padova,
  polimi,
  polito,
  pw,
  rwth,
  sapienza,
  tuberlin,
  tum,
  warsaw,
};

export function uniLogo(stem: string): string {
  const src = UNI_LOGOS[stem];
  if (src === undefined) throw new Error(`no university mark "${stem}" (mockup/assets.ts)`);
  return src;
}

export interface Photo {
  readonly avif: string;
  readonly webp: string;
  /** the 1x WebP, the <img> fallback */
  readonly src: string;
}

const srcset = (one: string, oneW: number, two: string, twoW: number): string =>
  `${one} ${String(oneW)}w, ${two} ${String(twoW)}w`;

export const HERO_PHOTO: Photo = {
  avif: srcset(hero412avif, 412, hero824avif, 824),
  webp: srcset(hero412webp, 412, hero824webp, 824),
  src: hero412webp,
};

export const CAMPUS_PHOTO: Photo = {
  avif: srcset(campus292avif, 292, campus584avif, 584),
  webp: srcset(campus292webp, 292, campus584webp, 584),
  src: campus292webp,
};

export const EUROPE_PHOTO: Photo = {
  avif: srcset(europe768avif, 768, europe1440avif, 1440),
  webp: srcset(europe768webp, 768, europe1440webp, 1440),
  src: europe768webp,
};
