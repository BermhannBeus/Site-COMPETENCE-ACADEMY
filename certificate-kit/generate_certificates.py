#!/usr/bin/env python3
"""Competence Academy – English certificate generator (faithful to Generate.psd).
   python generate_certificates.py students.csv
   python generate_certificates.py --verify CA-XXXX-XXXX-XXXX
CSV columns: name,formation,start_date,end_date[,student_id][,duration]   (dates: YYYY-MM-DD)
  start_date = day the student started the course   end_date = day the LAST quiz was completed
"""
import csv, sys, os, datetime, re, json, hmac, hashlib, base64, io
from PIL import Image, ImageDraw, ImageFont
from certificate_config import *

HERE = os.path.dirname(os.path.abspath(__file__))
A = lambda *p: os.path.join(HERE, 'assets', *p)
OUT = os.path.join(HERE, 'sortie')
REGISTRY = os.path.join(OUT, 'registry.jsonl')
SECRET = os.environ.get('CERT_SECRET', '').encode()

MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December']
en_date = lambda d: f"{d.day} {MONTHS[d.month-1]} {d.year}"

def font(names, size):
    for n in names:
        for p in (A('fonts', n), n):
            try: return ImageFont.truetype(p, int(size))
            except Exception: pass
    raise RuntimeError(f'font not found: {names}')
# Original fonts (put them in assets/fonts/) win automatically over the free stand-ins
F_SCRIPT = ['Bluestry.ttf', 'Bluestry.otf', 'GreatVibes-Regular.ttf']
F_TITLE  = ['Amador.ttf', 'Amador.otf', 'UnifrakturCook-Bold.ttf']
F_LIGHT  = ['HelveticaNeue-Light.ttf', 'Inter-Light.otf']
F_LIGHTI = ['HelveticaNeue-LightCond.ttf', 'HelveticaNeue-LightItalic.ttf', 'Inter-LightItalic.otf']
F_MEDIUM = ['HelveticaNeue-Medium.ttf', 'Inter-SemiBold.otf']
F_IMPACT = ['impact.ttf', 'Impact.ttf', 'Anton-Regular.ttf']

CX, TOP = 2096, 1076
NAME_MAX_W, BODY_MAX_W = 3200, 3700
DATE_CENTER = (3484, 2184)
W = 4191

# ---------------- name rule: never lose the margin ----------------
def _initial(tok): return '-'.join(p[0].upper() + '.' for p in tok.split('-') if p)
def shorten_name(name, fits):
    toks = re.sub(r'\s+', ' ', name.strip()).split(' ')
    if fits(' '.join(toks)) or len(toks) < 2: return ' '.join(toks)
    for i in range(1, len(toks)-1):                       # middle names -> initial + dot
        toks[i] = _initial(toks[i])
        if fits(' '.join(toks)): return ' '.join(toks)
    toks[0] = _initial(toks[0])                           # then first name
    return ' '.join(toks)

# ---------------- codes (unique per person) ----------------
ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'             # no 0/O/1/I
def auth_code(cert_id: str) -> str:
    if len(SECRET) < 32: raise RuntimeError('CERT_SECRET must contain at least 32 bytes.')
    h = hmac.new(SECRET, cert_id.encode(), hashlib.sha256).digest()
    n = int.from_bytes(h[:8], 'big'); s = ''
    for _ in range(12): s += ALPHABET[n % 32]; n //= 32
    return f"{CODE_PREFIX}-{s[:4]}-{s[4:8]}-{s[8:]}"
def load_registry():
    if not os.path.exists(REGISTRY): return []
    return [json.loads(l) for l in open(REGISTRY, encoding='utf-8') if l.strip()]
def register(rec):
    os.makedirs(OUT, exist_ok=True)
    with open(REGISTRY, 'a', encoding='utf-8') as fh: fh.write(json.dumps(rec, ensure_ascii=False)+'\n')
def issue_codes(student_id, formation, end):
    reg = load_registry(); key = f"{student_id}|{formation}"
    for r in reg:                                           # idempotent: same student+formation => same codes
        if r['key'] == key: return r['auth_code'], r['validation_no'], False
    seq = 1 + max([r['seq'] for r in reg if r['year'] == end.year] or [0])
    a, v = auth_code(f"{key}|{end.isoformat()}"), f"{CODE_PREFIX}-{end.year}-{seq:06d}"
    register(dict(key=key, seq=seq, year=end.year, auth_code=a, validation_no=v, formation=formation, issued=end.isoformat()))
    return a, v, True

# ---------------- drawing helpers ----------------
def draw_fit(d, xy, text, names, size, maxw, minsize=30, **kw):
    while size > minsize and d.textlength(text, font=font(names, size)) > maxw: size -= 2
    d.text(xy, text, font=font(names, size), **kw)
def mixed_line(d, parts, y, cx=CX):
    w = sum(d.textlength(t, font=f) for t, f in parts); x = cx - w/2
    for t, f in parts: d.text((x, y), t, font=f, fill=WHITE, anchor='ls'); x += d.textlength(t, font=f)
def wrap(d, text, f, maxw):
    lines, cur = [], ''
    for w in text.split():
        t = (cur+' '+w).strip()
        if d.textlength(t, font=f) <= maxw: cur = t
        else: lines.append(cur); cur = w
    return lines + [cur]
def period(start, end):
    if not start or start == end: return TEXT['delivered_same_day'], {}
    if start.year == end.year: s = f"{start.day} {MONTHS[start.month-1]}"
    else: s = en_date(start)
    return TEXT['delivered'], dict(start=s)

def make(name, formation, start, end, student_id=None, duration=None, out=None,
         auth_code_override=None, validation_no_override=None, return_bytes=False):
    student_id = student_id or re.sub(r'\W+', '', name).lower()
    if auth_code_override and validation_no_override:
        a_code, v_no = auth_code_override, validation_no_override
    else:
        a_code, v_no, _ = issue_codes(student_id, formation, end)
    img = Image.open(A('layer_base.png')).convert('RGB'); d = ImageDraw.Draw(img)
    # captions first, signatures on top (same stacking as the PSD)
    s_cap = 63
    for key, cx, base in (('cap_left', 754, 2830), ('cap_mid', 2093, 3017), ('cap_right', 3466, 2833)):
        d.text((cx, base), TEXT[key], font=font(F_LIGHT, s_cap), fill=NAVY, anchor='ms')
    img.paste(Image.open(A('layer_signatures.png')), (0, 0), Image.open(A('layer_signatures.png')))
    # header texts
    d.text((1532, 381), TEXT['tagline'], font=font(F_LIGHT, 58), fill=NAVY, anchor='ls')
    draw_fit(d, (2095, 690), TEXT['title'], F_TITLE, 159, 1520, fill=NAVY, anchor='ms')
    draw_fit(d, (2095, 784), TEXT['subtitle'], F_LIGHTI, 74, 1000, fill=NAVY, anchor='ms')
    # body
    s = 58; f_l, f_imp = font(F_LIGHT, s), font(F_IMPACT, s)
    f_name = font(F_SCRIPT, 158)
    shown = shorten_name(name, lambda t: d.textlength(t, font=f_name) <= NAME_MAX_W)
    draw_fit(d, (CX, TOP+105), shown, F_SCRIPT, 158, NAME_MAX_W, fill=WHITE, anchor='ms')
    n = duration or f"{max(1, (end - (start or end)).days + 1)}-day"
    d.text((CX, TOP+250), TEXT['intro'].format(duration=n), font=f_l, fill=WHITE, anchor='ls' if False else 'ms')
    draw_fit(d, (CX, TOP+368), formation.upper(), F_MEDIUM, s*1.05, BODY_MAX_W, fill=WHITE, anchor='ms')
    tpl, kw = period(start, end); pre, brand, post = tpl
    mixed_line(d, [(pre, f_l), (brand, f_imp), (post.format(end=en_date(end), **kw), f_l)], TOP+488)
    y = TOP+606
    for ln in wrap(d, TEXT['paragraph'], f_l, BODY_MAX_W): d.text((CX, y), ln, font=f_l, fill=WHITE, anchor='ms'); y += 58
    d.text((CX, y), TEXT['witness'], font=f_l, fill=WHITE, anchor='ms')
    d.text(DATE_CENTER, TEXT['issued'].format(date=en_date(end)), font=f_l, fill=WHITE, anchor='mm')
    # authentication block: top-right, stacked, 10 px on a 1200 px-wide screen
    px = round(W / SCREEN_REFERENCE_WIDTH * CODE_FONT_PX_ON_SCREEN)
    fl, fv = font(F_LIGHT, px), font(F_MEDIUM, px); x_right, y1, gap = W-150, 120, round(px*1.5)
    for i, (lab, val) in enumerate(((TEXT['auth_label'], a_code), (TEXT['valid_label'], v_no))):
        y = y1 + i*gap; wv = d.textlength(val, font=fv)
        d.text((x_right, y), val, font=fv, fill=NAVY, anchor='rs')
        d.text((x_right-wv-px*0.4, y), lab, font=fl, fill=NAVY, anchor='rs')
    if return_bytes:
        png = io.BytesIO()
        pdf = io.BytesIO()
        img.save(png, format='PNG', dpi=(300, 300))
        img.convert('RGB').save(pdf, format='PDF', resolution=300)
        return {
            'png': base64.b64encode(png.getvalue()).decode('ascii'),
            'pdf': base64.b64encode(pdf.getvalue()).decode('ascii'),
            'authentication_code': a_code,
            'validation_no': v_no,
            'display_name': shown
        }
    out = out or os.path.join(OUT, re.sub(r'[^\w\-]+', '_', name))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    img.save(out+'.png', dpi=(300, 300)); img.save(out+'.pdf', resolution=300)
    return out, shown, a_code, v_no

if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--render-json':
        try:
            data = json.load(sys.stdin)
            iso = datetime.date.fromisoformat
            result = make(
                str(data['name']).strip(),
                str(data['formation']).strip(),
                iso(data['start_date']),
                iso(data['end_date']),
                str(data['student_id']),
                data.get('duration'),
                auth_code_override=str(data['authentication_code']),
                validation_no_override=str(data['validation_no']),
                return_bytes=True
            )
            json.dump({'success': True, **result}, sys.stdout, ensure_ascii=False)
        except Exception as error:
            print(json.dumps({'success': False, 'message': str(error)}, ensure_ascii=False), file=sys.stderr)
            sys.exit(1)
    elif len(sys.argv) > 1 and sys.argv[1] == '--verify':
        code = sys.argv[2].strip().upper()
        hit = [r for r in load_registry() if code in (r['auth_code'], r['validation_no'])]
        print('VALID ✔' if hit else 'NOT FOUND ✘', *hit); sys.exit(0 if hit else 1)
    elif len(sys.argv) > 1:
        with open(sys.argv[1], newline='', encoding='utf-8-sig') as fh:
            for r in csv.DictReader(fh):
                iso = datetime.date.fromisoformat
                print('✔', *make(r['name'].strip(), r['formation'].strip(), iso(r['start_date']), iso(r['end_date']),
                                  r.get('student_id') or None, r.get('duration') or None))
    else:
        print('Usage: generate_certificates.py students.csv | --verify CODE | --render-json', file=sys.stderr)
        sys.exit(2)
