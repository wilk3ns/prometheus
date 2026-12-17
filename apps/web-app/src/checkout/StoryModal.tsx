import { useEffect, useRef, useState } from 'preact/hooks';
import { siteOrigin } from '../config';
import { m } from '../i18n';
import { locale } from '../locale';
import type { MatchRow } from '../matches/api';
import { Modal } from '../portal/Modal';
import { showToast } from '../toast';
import { CHECKOUT_COPY } from './copy';
import { drawStory, storyFacts, type StoryText } from './story';

/**
 * PORT of the mockup's Story Card modal (vault mockup/dashboard.html `#storyModal`: `.modal-story`, the `.story-card-916` preview with
 * its brand line, season chip, kicker, headline, highlight list and foot; Download PNG and Copy Caption). Real data: the counts of the
 * server's match list (story.ts), the real admission season and the site's own host. PORT changes: the mockup's highlight lines are
 * sample claims (DSU / Stipendium Hungaricum, "12-Yr Diploma Verified"; no data route for the diploma) — the slots carry the counts the
 * server supports (studio text, pending), lines with a zero count are left out; the caption's "118ms" is sample and is not used; where
 * the browser can share files (Web Share Level 2) a third button shares the PNG itself (no-mockup state). Nothing is uploaded.
 */
export function StoryModal(props: { readonly rows: readonly MatchRow[]; readonly onClose: () => void }) {
  const shown = locale.value;
  const mock = m.value;
  const copy = CHECKOUT_COPY[shown];
  const facts = storyFacts(props.rows);
  const host = new URL(siteOrigin()).host;
  const highlights = [
    ...(facts.scholarships > 0 ? [copy.storyScholarships(facts.scholarships)] : []),
    ...(facts.zeroTuition > 0 ? [copy.storyZeroTuition(facts.zeroTuition)] : []),
    copy.storyCountries(facts.countries),
  ];
  const text: StoryText = {
    brand: 'prometheus.',
    kickerLine: copy.storyKicker,
    headline: facts.eligible > 0 ? copy.storyHeadline(facts.eligible) : copy.storyMatched(facts.universities),
    highlights,
    // R4c N-P: the PNG carries the preview's foot (the site's host and the claim line), as .story-card-foot draws it
    foot: `${host} · ${copy.storyFootClaim}`,
  };
  const [busy, setBusy] = useState(false);
  const [shareable, setShareable] = useState(false);
  const png = useRef<Promise<Blob> | null>(null);
  const fileName = `prometheus-${facts.season.toLowerCase()}-eligibility-story.png`;

  const render = (): Promise<Blob> => {
    png.current ??= drawStory(text, {
      multilingual: shown !== 'en',
      token: (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
      fonts: document.fonts,
    });
    return png.current;
  };

  useEffect(() => {
    // Web Share Level 2 with files: decided on a real PNG, never assumed
    if (typeof navigator.canShare !== 'function') return;
    let live = true;
    render().then(
      (blob) => {
        if (live)
          setShareable(navigator.canShare({ files: [new File([blob], fileName, { type: 'image/png' })] }));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one PNG per open modal
  }, []);

  const download = async (): Promise<void> => {
    setBusy(true);
    try {
      const url = URL.createObjectURL(await render());
      const link = document.createElement('a');
      link.download = fileName;
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(mock['story.downloaded']);
    } catch {
      png.current = null;
      showToast(copy.storyFailed);
    } finally {
      setBusy(false);
    }
  };

  const share = async (): Promise<void> => {
    try {
      const blob = await render();
      await navigator.share({ files: [new File([blob], fileName, { type: 'image/png' })] });
    } catch {
      // the person closed the share sheet, or the browser refused: nothing to report
    }
  };

  const caption = (): void => {
    void navigator.clipboard?.writeText(copy.storyCaption(facts.season, host)).catch(() => undefined);
    showToast(mock['story.captionCopied']);
  };

  return (
    <Modal id="storyModal" labelledBy="storyModalTitle" panelClass="modal-story" onClose={props.onClose}>
      <div class="modal-head">
        <div>
          <span class="mono-tag-stone" data-copy-pending="checkout-static">
            {copy.storyTag}
          </span>
          <h2 class="modal-title" id="storyModalTitle">
            {mock['story.title']}
          </h2>
        </div>
        <button
          type="button"
          class="icon-btn-light modal-close-x"
          aria-label={copy.close}
          onClick={props.onClose}
        >
          ✕
        </button>
      </div>
      <div class="story-preview-wrap">
        <div class="story-card-916" id="storyCardVisual" role="img" aria-label={copy.storyAlt}>
          <div class="story-card-top">
            <span class="story-brand-txt">
              prometheus<span>.</span>
            </span>
            <span class="story-season-chip">{facts.season}</span>
          </div>
          <div class="story-card-hero">
            <p class="story-card-kicker" id="storyCardKicker" data-copy-pending="checkout-static">
              {copy.storyKicker}
            </p>
            <h3 class="story-card-headline" id="storyCardHeadline" data-copy-pending="checkout-static">
              {text.headline}
            </h3>
          </div>
          <ul class="story-card-highlights" id="storyCardHighlights" data-copy-pending="story-lines">
            {highlights.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div class="story-card-foot">
            <span>{host}</span>
            <span data-copy-pending="checkout-static">{copy.storyFootClaim}</span>
          </div>
        </div>
      </div>
      <div class="modal-actions-row">
        <button
          type="button"
          class="btn-charcoal-md"
          id="downloadStoryPngBtn"
          aria-busy={busy ? true : undefined}
          onClick={() => void download()}
        >
          {mock['story.download']}
        </button>
        <button type="button" class="btn-outline-md" id="copyStoryCaptionBtn" onClick={caption}>
          {mock['story.copyCaption']}
        </button>
        {shareable && (
          <button
            type="button"
            class="btn-outline-md"
            id="shareStoryPngBtn"
            data-copy-pending="story-lines"
            onClick={() => void share()}
          >
            {copy.storyShare}
          </button>
        )}
      </div>
    </Modal>
  );
}
