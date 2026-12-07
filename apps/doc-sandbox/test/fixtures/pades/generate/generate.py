"""
DEV-TIME TOOL ONLY (TC-18 4, TC-22 Q6): generates the synthetic PAdES fixtures F1-F13 into the output directory (argv[1]).
Never imported by, copied into or run by the doc-sandbox image, compose or default CI; CI checks the committed bytes against
fixtures.sha256 and never regenerates. Every document is synthetic (a few lines of English text), signed by a throwaway TEST CA
(pki/certomancer.yml) whose private keys exist only in the container's tmpfs.

pyHanko (+ certomancer) produces the cryptographic parts: F1 (B-B), F2 (B-LT), F3 (B-LTA), F7 (two signatures) and the CMS blobs of
the rest. F4-F6, F8-F13 are hand-assembled here with zlib/struct: a classic-xref base document, a hand-signed first revision and a
hand-written second revision, so each fixture breaks exactly ONE rule of the 5-gate check (the rest of it stays valid).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import struct
import sys
import zlib
from datetime import datetime, timedelta, timezone
from importlib import metadata
from io import BytesIO
from pathlib import Path

from certomancer.registry import ArchLabel, CertLabel, CertomancerConfig, KeyLabel, ServiceLabel
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from pyhanko.pdf_utils.incremental_writer import IncrementalPdfFileWriter
from pyhanko.sign import fields, signers, timestamps
from pyhanko.sign.fields import SigFieldSpec
from pyhanko_certvalidator import ValidationContext
from pyhanko_certvalidator.registry import SimpleCertificateStore

GEN_DIR = Path(__file__).resolve().parent
KEY_DIR = Path('/tmp/pades-keys')
CONTENTS_HEX = 24576  # reserved /Contents capacity (hex digits) of the hand-signed fixtures
NOW = datetime.now(timezone.utc).replace(microsecond=0)


# --------------------------------------------------------------------------------------------------------------- PKI
class Pki:
    def __init__(self) -> None:
        KEY_DIR.mkdir(parents=True, exist_ok=True)
        for name in ('root', 'signer', 'signer2', 'tsa'):
            key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            (KEY_DIR / f'{name}.pem').write_bytes(
                key.private_bytes(
                    serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
                )
            )
        arch = CertomancerConfig.from_file(str(GEN_DIR / 'pki' / 'certomancer.yml'), key_search_dir=str(KEY_DIR.parent)).get_pki_arch(
            ArchLabel('prometheus-test')
        )
        self.root = arch.get_cert(CertLabel('root'))
        self.signer_cert = arch.get_cert(CertLabel('signer'))
        self.signer2_cert = arch.get_cert(CertLabel('signer2'))
        self.tsa_cert = arch.get_cert(CertLabel('tsa'))
        self.crl = arch.service_registry.get_crl(ServiceLabel('root-crl'), at_time=NOW)
        store = SimpleCertificateStore.from_certs([self.root])
        self.signer = signers.SimpleSigner(
            self.signer_cert, arch.key_set.get_private_key(KeyLabel('signer')), cert_registry=store
        )
        self.signer2 = signers.SimpleSigner(
            self.signer2_cert, arch.key_set.get_private_key(KeyLabel('signer2')), cert_registry=store
        )
        self.tsa = timestamps.DummyTimeStamper(
            tsa_cert=self.tsa_cert,
            tsa_key=arch.key_set.get_private_key(KeyLabel('tsa')),
            certs_to_embed=store,
            fixed_dt=NOW,
        )

    def validation_context(self) -> ValidationContext:
        return ValidationContext(
            trust_roots=[self.root],
            other_certs=[self.signer_cert, self.signer2_cert, self.tsa_cert],
            crls=[self.crl],
            allow_fetching=False,
            revocation_mode='hard-fail',
            moment=NOW,
        )


# ------------------------------------------------------------------------------------------------- hand-written PDF
def obj(n: int, body: bytes) -> bytes:
    return f'{n} 0 obj\n'.encode() + body + b'\nendobj\n'


def stream(dict_inner: str, data: bytes, deflate: bool = False) -> bytes:
    if deflate:
        data = zlib.compress(data, 9)
        dict_inner += ' /Filter /FlateDecode'
    return f'<< {dict_inner} /Length {len(data)} >>\nstream\n'.encode() + data + b'\nendstream'


def text_content(lines: list[str]) -> bytes:
    body = ['BT /F1 14 Tf 72 720 Td 18 TL']
    for ln in lines:
        body.append(f'({ln}) Tj T*')
    body.append('ET')
    return '\n'.join(body).encode('ascii')


def catalog(extra: str = '', acroform: bool = False) -> bytes:
    af = ' /AcroForm << /Fields [6 0 R] /SigFlags 3 >>' if acroform else ''
    return f'<< /Type /Catalog /Pages 2 0 R{af}{extra} >>'.encode()


def page(n: int, contents: int, annots: str = '') -> bytes:
    a = f' /Annots [{annots}]' if annots else ''
    return (
        f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {contents} 0 R'
        f' /Resources << /Font << /F1 5 0 R >> >>{a} >>'
    ).encode()


def base_objects(signed: bool, sig_extra: bytes = b'') -> dict[int, bytes]:
    """
    Objects 1-11 of the shared synthetic two-page document. 6/7 (signature field + dict) exist only when `signed`; `sig_extra`
    is dict text placed right after the /Contents string (F10 signs it INTO the gap).
    """
    objs: dict[int, bytes] = {
        1: catalog(acroform=signed),
        2: b'<< /Type /Pages /Kids [3 0 R 8 0 R] /Count 2 >>',
        3: page(3, 4, '6 0 R' if signed else ''),
        4: stream('', text_content(['PROMETHEUS PADES FIXTURE (synthetic)', 'Page one: the signed page.'])),
        5: b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        8: page(8, 9),
        9: stream('', text_content(['Page two: also signed.'])),
        10: b'<< /Producer (prometheus pades fixture generator) >>',
        11: stream('', b'PROMETHEUS-TEST-ORPHAN: referenced by nothing'),
    }
    if signed:
        objs[6] = b'<< /Type /Annot /Subtype /Widget /FT /Sig /T (Sig1) /Rect [0 0 0 0] /F 132 /P 3 0 R /V 7 0 R >>'
        objs[7] = (
            b'<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 0000000000 0000000000 0000000000] '
            + b'/Contents <' + b'0' * CONTENTS_HEX + b'>' + sig_extra + b' /M (D:20261208090000Z) /Name (Prometheus TEST Signer 1) >>'
        )
    return objs


def write_full(objs: dict[int, bytes]) -> bytes:
    out = bytearray(b'%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')
    offs: dict[int, int] = {}
    for n in sorted(objs):
        offs[n] = len(out)
        out += obj(n, objs[n])
    size = max(objs) + 1
    xref_at = len(out)
    out += f'xref\n0 {size}\n'.encode()
    out += b'0000000000 65535 f \n'
    for n in range(1, size):
        out += (f'{offs[n]:010d} 00000 n \n' if n in offs else b'0000000000 00000 f \n'.decode()).encode()
    info = ' /Info 10 0 R' if 10 in objs else ''
    out += f'trailer\n<< /Size {size} /Root 1 0 R{info} >>\nstartxref\n{xref_at}\n%%EOF\n'.encode()
    return bytes(out)


def startxref_of(pdf: bytes) -> int:
    m = re.search(rb'startxref\s+(\d+)\s+%%EOF\s*$', pdf)
    assert m is not None
    return int(m.group(1))


def append_revision(
    prev: bytes, objs: dict[int, bytes], size: int, freed: tuple[int, ...] = (), trailer_extra: str = ''
) -> bytes:
    """Classic-xref incremental update: every object in `objs` is (re)written, every number in `freed` is put on the free list."""
    out = bytearray(prev)
    offs: dict[int, int] = {}
    for n in sorted(objs):
        offs[n] = len(out)
        out += obj(n, objs[n])
    xref_at = len(out)
    out += b'xref\n'
    if freed:
        out += f'0 1\n{freed[0]:010d} 65535 f \n'.encode()
        for i, n in enumerate(freed):
            nxt = freed[i + 1] if i + 1 < len(freed) else 0
            out += f'{n} 1\n{nxt:010d} 00001 f \n'.encode()
    for n in sorted(offs):
        out += f'{n} 1\n{offs[n]:010d} 00000 n \n'.encode()
    out += f'trailer\n<< /Size {size} /Root 1 0 R /Info 10 0 R /Prev {startxref_of(prev)}{trailer_extra} >>\nstartxref\n{xref_at}\n%%EOF\n'.encode()
    return bytes(out)


def sign_hand(
    pdf: bytes, pki: Pki, *, hidden_after_contents: bytes = b'', trim_tail: int = 0
) -> bytes:
    """
    Fills the placeholder of the single signature in `pdf` with a real PAdES CMS (SHA-256, signature timestamp) over the two byte
    ranges. `hidden_after_contents`: the dict text that `base_objects(sig_extra=...)` placed after /Contents, which the gap then
    swallows (F10: a gap wider than the /Contents hex string). `trim_tail`: the signed range stops this many bytes before the end of the file (F11).
    """
    lt = pdf.index(b'/Contents <') + len(b'/Contents ')
    gt = pdf.index(b'>', lt)
    assert pdf[gt + 1 : gt + 1 + len(hidden_after_contents)] == hidden_after_contents
    b, c = lt, gt + 1 + len(hidden_after_contents)
    d = len(pdf) - c - trim_tail
    br = f'/ByteRange [0 {b:010d} {c:010d} {d:010d}]'.encode()
    pdf = re.sub(rb'/ByteRange \[0 0{10} 0{10} 0{10}\]', lambda _m: br, pdf, count=1)
    digest = hashlib.sha256(pdf[:b] + pdf[c : c + d]).digest()
    cms = asyncio.run(pki.signer.async_sign(digest, 'sha256', use_pades=True, timestamper=pki.tsa)).dump()
    hexed = cms.hex().upper().encode()
    assert len(hexed) <= CONTENTS_HEX, (len(hexed), CONTENTS_HEX)
    filled = b'<' + hexed + b'0' * (CONTENTS_HEX - len(hexed)) + b'>'
    return pdf[:b] + filled + hidden_after_contents + pdf[c:]


def dss_objects(pki: Pki, first: int = 20) -> tuple[dict[int, bytes], int]:
    """/Certs + /CRLs streams and the /DSS dict; returns (objects, dss object number)."""
    items = [pki.root.dump(), pki.signer_cert.dump(), pki.tsa_cert.dump()]
    objs: dict[int, bytes] = {}
    certs = []
    for i, der in enumerate(items):
        objs[first + i] = stream('', der)
        certs.append(f'{first + i} 0 R')
    crl_n = first + len(items)
    objs[crl_n] = stream('', pki.crl.dump())
    dss_n = crl_n + 1
    objs[dss_n] = f'<< /Type /DSS /Certs [{" ".join(certs)}] /CRLs [{crl_n} 0 R] >>'.encode()
    return objs, dss_n


def blt(pki: Pki, extra_catalog: str = '', extra_objs: dict[int, bytes] | None = None, **sign_kw: object) -> bytes:
    """Hand-signed rev 1 + a clean DSS rev 2 (catalog + /DSS + its streams). The reference B-LT shape of the hand fixtures."""
    hidden = bytes(sign_kw.get('hidden_after_contents', b''))  # type: ignore[arg-type]
    rev1 = sign_hand(write_full(base_objects(True, hidden)), pki, **sign_kw)  # type: ignore[arg-type]
    objs, dss_n = dss_objects(pki)
    objs[1] = catalog(f' /DSS {dss_n} 0 R{extra_catalog}', acroform=True)
    objs.update(extra_objs or {})
    return append_revision(rev1, objs, size=max(objs) + 1)


# ---------------------------------------------------------------------------------------------------------- fixtures
def pyhanko_sign(pdf: bytes, pki: Pki, **meta_kw: object) -> bytes:
    w = IncrementalPdfFileWriter(BytesIO(pdf))
    meta = signers.PdfSignatureMetadata(field_name='Sig1', md_algorithm='sha256', **meta_kw)  # type: ignore[arg-type]
    ts = pki.tsa if meta_kw.get('embed_validation_info') or meta_kw.get('use_pades_lta') else None
    out = BytesIO()
    signers.PdfSigner(meta, signer=pki.signer, timestamper=ts).sign_pdf(w, output=out)
    return out.getvalue()


def f7_two_signatures(pdf: bytes, pki: Pki) -> bytes:
    first = pyhanko_sign(pdf, pki, subfilter=fields.SigSeedSubFilter.PADES)
    w = IncrementalPdfFileWriter(BytesIO(first))
    meta = signers.PdfSignatureMetadata(field_name='Sig2', md_algorithm='sha256', subfilter=fields.SigSeedSubFilter.PADES)
    out = BytesIO()
    signers.PdfSigner(meta, signer=pki.signer2, new_field_spec=SigFieldSpec('Sig2')).sign_pdf(w, output=out)
    return out.getvalue()


def f8_objstm_active(pki: Pki) -> bytes:
    """Rev 2 is an xref-STREAM revision whose compressed /ObjStm replaces the catalog with one carrying /OpenAction -> JavaScript."""
    rev1 = sign_hand(write_full(base_objects(True)), pki)
    cat = catalog(' /OpenAction 21 0 R', acroform=True)
    act = b'<< /Type /Action /S /JavaScript /JS (app.alert\\(1\\)) >>'
    header = f'1 0 21 {len(cat) + 1} '.encode()
    objstm = stream(f'/Type /ObjStm /N 2 /First {len(header)}', header + cat + b' ' + act, deflate=True)
    out = bytearray(rev1)
    os_off = len(out)
    out += obj(20, objstm)
    xr_off = len(out)
    entries = (
        struct.pack('>BIH', 2, 20, 0)  # obj 1: compressed in 20, index 0
        + struct.pack('>BIH', 1, os_off, 0)  # obj 20
        + struct.pack('>BIH', 2, 20, 1)  # obj 21
        + struct.pack('>BIH', 1, xr_off, 0)  # obj 22 (this stream)
    )
    xr = stream(
        f'/Type /XRef /Size 23 /W [1 4 2] /Index [1 1 20 3] /Root 1 0 R /Info 10 0 R /Prev {startxref_of(rev1)}',
        entries,
        deflate=True,
    )
    out += obj(22, xr)
    out += f'startxref\n{xr_off}\n%%EOF\n'.encode()
    return bytes(out)


def overlay_objs(target: int) -> dict[int, bytes]:
    """Page `target` (3 or 8) rewritten with a full-page white /Stamp annotation (own appearance stream) over the signed content."""
    page_obj = page(3, 4, '6 0 R 30 0 R') if target == 3 else page(8, 9, '30 0 R')
    return {
        target: page_obj,
        30: b'<< /Type /Annot /Subtype /Stamp /Rect [0 0 612 792] /F 4 /AP << /N 31 0 R >> >>',
        31: stream('/Type /XObject /Subtype /Form /BBox [0 0 612 792]', b'1 1 1 rg 0 0 612 792 re f'),
    }


def build_all(pki: Pki) -> dict[str, bytes]:
    unsigned = write_full(base_objects(False))
    dss_objs, dss_n = dss_objects(pki)
    fx: dict[str, bytes] = {}
    fx['F1'] = pyhanko_sign(unsigned, pki, subfilter=fields.SigSeedSubFilter.PADES)
    fx['F2'] = pyhanko_sign(
        unsigned, pki, subfilter=fields.SigSeedSubFilter.PADES, embed_validation_info=True, validation_context=pki.validation_context()
    )
    fx['F3'] = pyhanko_sign(
        unsigned,
        pki,
        subfilter=fields.SigSeedSubFilter.PADES,
        embed_validation_info=True,
        validation_context=pki.validation_context(),
        use_pades_lta=True,
    )
    fx['F4'] = blt(pki, extra_objs=overlay_objs(3))
    fx['F5'] = blt(pki, extra_objs={5: b'<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>'})
    poisoned = dict(dss_objs)
    poisoned[dss_n] = (
        b'<< /Type /DSS /Certs [3 0 R] /AA << /O << /S /JavaScript /JS (app.alert\\(1\\)) >> >> >>'
    )
    rev1 = sign_hand(write_full(base_objects(True)), pki)
    poisoned[1] = catalog(f' /DSS {dss_n} 0 R', acroform=True)
    fx['F6'] = append_revision(rev1, poisoned, size=max(poisoned) + 1)
    fx['F7'] = f7_two_signatures(unsigned, pki)
    fx['F8'] = f8_objstm_active(pki)
    fx['F9'] = blt(pki, extra_catalog=' /Extensions << /ESIC << /BaseVersion /1.7 /ExtensionLevel 1 >> >>')
    fx['F10'] = blt(pki, hidden_after_contents=b' /Hidden <</A 1>>')
    fx['F11'] = blt(pki, trim_tail=len(b'%%EOF\n'))
    # F12: the clean B-LT revision 2 also frees orphan object 11
    rev1_12 = sign_hand(write_full(base_objects(True)), pki)
    o12 = dict(dss_objs)
    o12[1] = catalog(f' /DSS {dss_n} 0 R', acroform=True)
    fx['F12'] = append_revision(rev1_12, o12, size=max(o12) + 1, freed=(11,))
    fx['F13'] = blt(pki, extra_objs=overlay_objs(8))
    return fx


def main() -> None:
    out = Path(sys.argv[1])
    pki = Pki()
    fx = build_all(pki)
    lines = []
    summary = {}
    for name in sorted(fx, key=lambda s: int(s[1:])):
        data = fx[name]
        (out / f'{name}.pdf').write_bytes(data)
        digest = hashlib.sha256(data).hexdigest()
        lines.append(f'{digest}  {name}.pdf')
        summary[name] = {'bytes': len(data), 'sha256': digest}
    (out / 'fixtures.sha256').write_text('\n'.join(lines) + '\n')
    pkgs = {p: metadata.version(p) for p in ('pyhanko', 'pyhanko-certvalidator', 'certomancer', 'asn1crypto', 'cryptography')}
    (out / 'generation.json').write_text(
        json.dumps({'generated_at': NOW.isoformat(), 'packages': pkgs, 'python': sys.version.split()[0], 'fixtures': summary}, indent=2)
        + '\n'
    )
    print(json.dumps(summary, indent=1))


if __name__ == '__main__':
    main()
