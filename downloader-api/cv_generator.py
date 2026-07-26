"""
CV Generator — 4 templates profissionais em PDF
Templates:
  1. executive   — clássico elegante, barra lateral azul escura
  2. modern      — design moderno com foto, barra colorida
  3. minimal     — clean minimalista preto e branco
  4. creative    — criativo com cor de destaque e secções em caixas
"""

import io
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import cm
from reportlab.lib.colors import HexColor, black, white
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.enums import TA_LEFT, TA_RIGHT, TA_JUSTIFY
from reportlab.lib.utils import ImageReader
from reportlab.platypus import (
    SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle,
    HRFlowable
)
from reportlab.pdfgen import canvas
from reportlab.platypus import Flowable

W, H = A4  # 595.27 x 841.89 pts


# ─────────────────────────────────────────────────────────────────────────────
# Helpers
# ─────────────────────────────────────────────────────────────────────────────

def hex_color(h):
    h = h.lstrip("#")
    return HexColor(f"#{h}")


def _skill_bar(canvas_obj, x, y, width, percent, color, bg="#E0E0E0"):
    """Desenha uma barra de progresso para skills."""
    bar_h = 6
    canvas_obj.setFillColor(hex_color(bg))
    canvas_obj.roundRect(x, y, width, bar_h, 3, fill=1, stroke=0)
    canvas_obj.setFillColor(hex_color(color))
    canvas_obj.roundRect(x, y, width * percent, bar_h, 3, fill=1, stroke=0)


def _image_reader(photo_bytes):
    if not photo_bytes:
        return None
    try:
        return ImageReader(io.BytesIO(photo_bytes))
    except Exception:
        return None


def _draw_footer(canvas_obj, dados, color="#888888"):
    canvas_obj.saveState()
    canvas_obj.setStrokeColor(hex_color(color))
    canvas_obj.setLineWidth(0.6)
    canvas_obj.line(1.5 * cm, 1.3 * cm, W - 1.5 * cm, 1.3 * cm)
    canvas_obj.setFillColor(hex_color(color))
    canvas_obj.setFont("Helvetica", 8)
    left = _join_contacts(
        dados.get("email", ""),
        dados.get("telefone", ""),
        dados.get("localizacao", ""),
        sep="   |   ",
    )
    if left:
        canvas_obj.drawString(1.5 * cm, 0.85 * cm, left[:110])
    canvas_obj.drawRightString(W - 1.5 * cm, 0.85 * cm, f"Pagina {canvas_obj.getPageNumber()}")
    canvas_obj.restoreState()


class SkillBar(Flowable):
    """Flowable que desenha label + barra de progresso."""
    def __init__(self, label, percent, color="#2E86C1", width=200):
        Flowable.__init__(self)
        self.label = label
        self.percent = percent
        self.color = color
        self.bar_width = width
        self.height = 20

    def draw(self):
        c = self.canv
        c.setFont("Helvetica", 8)
        c.setFillColor(hex_color("#333333"))
        c.drawString(0, 8, self.label)
        _skill_bar(c, 0, 0, self.bar_width, self.percent, self.color)

    def wrap(self, *args):
        return (self.bar_width, self.height)


class ColorRect(Flowable):
    """Rectângulo colorido de fundo — usado em cabeçalhos."""
    def __init__(self, width, height, color):
        Flowable.__init__(self)
        self.rect_width = width
        self.rect_height = height
        self.color = color

    def draw(self):
        self.canv.setFillColor(hex_color(self.color))
        self.canv.rect(0, 0, self.rect_width, self.rect_height, fill=1, stroke=0)

    def wrap(self, *args):
        return (self.rect_width, self.rect_height)


def _style(name="normal", size=10, bold=False, color="#333333",
           align=TA_LEFT, space_before=0, space_after=4, leading=None):
    return ParagraphStyle(
        name,
        fontSize=size,
        fontName="Helvetica-Bold" if bold else "Helvetica",
        textColor=hex_color(color),
        alignment=align,
        spaceBefore=space_before,
        spaceAfter=space_after,
        leading=leading or (size * 1.3),
    )


def _p(text, **kw):
    return Paragraph(text or "", _style(**kw))


def _section_title(text, color="1A1A2E", size=11):
    return [
        Spacer(1, 8),
        Paragraph(text.upper(), _style("sec", size, True, color, space_before=4, space_after=2)),
        HRFlowable(width="100%", thickness=1.5, color=hex_color(color), spaceAfter=6),
    ]


def _exp_entry(exp):
    items = [
        Paragraph(f"<b>{exp.get('cargo','')}</b> — {exp.get('empresa','')}", _style(size=10, bold=False)),
        Paragraph(f"<i>{exp.get('periodo','')}</i>", _style(size=9, color="#666666", space_after=2)),
    ]
    for desc in exp.get("descricao", []):
        items.append(Paragraph(f"• {desc}", _style(size=9, color="#444444")))
    items.append(Spacer(1, 4))
    return items


def _edu_entry(edu):
    return [
        Paragraph(f"<b>{edu.get('curso','')}</b>", _style(size=10)),
        Paragraph(f"{edu.get('instituicao','')} | {edu.get('periodo','')}", _style(size=9, color="#666666")),
        Paragraph(edu.get("detalhes", ""), _style(size=9, color="#555555", space_after=4)),
    ]


# ─────────────────────────────────────────────────────────────────────────────
# TEMPLATE 1 — EXECUTIVE (barra lateral azul escura)
# ─────────────────────────────────────────────────────────────────────────────

def gerar_executive(dados, photo_bytes=None) -> bytes:
    buf = io.BytesIO()
    BLUE = "1A237E"
    ACCENT = "3949AB"

    def on_page(c, doc):
        # Barra lateral esquerda
        c.setFillColor(hex_color(BLUE))
        c.rect(0, 0, 5.5 * cm, H, fill=1, stroke=0)
        # Linha vertical de separação
        c.setFillColor(hex_color(ACCENT))
        c.rect(5.5 * cm, 0, 2, H, fill=1, stroke=0)

    doc = SimpleDocTemplate(
        buf, pagesize=A4,
        leftMargin=6 * cm, rightMargin=1.5 * cm,
        topMargin=1.5 * cm, bottomMargin=1.5 * cm,
    )

    story = []
    W_main = W - 6 * cm - 1.5 * cm

    # ── Cabeçalho
    story += [
        _p(dados["nome"].upper(), size=22, bold=True, color="1A237E", space_before=0, space_after=2),
        _p(dados["titulo"], size=13, color="3949AB", space_after=8) if dados["titulo"] else Spacer(1, 2),
        HRFlowable(width=W_main, thickness=2, color=hex_color(BLUE), spaceAfter=10),
    ]

    # ── Resumo
    story += _section_title("Resumo Profissional", BLUE)
    story.append(_p(dados.get("resumo", ""), size=9.5, color="444444", align=TA_JUSTIFY, space_after=6))

    # ── Experiência
    story += _section_title("Experiência Profissional", BLUE)
    for exp in dados.get("experiencia", []):
        story += _exp_entry(exp)

    # ── Formação
    story += _section_title("Formação Académica", BLUE)
    for edu in dados.get("formacao", []):
        story += _edu_entry(edu)

    # ── Competências (tabela 2 col)
    story += _section_title("Competências Técnicas", BLUE)
    comps = dados.get("competencias", {})
    rows = []
    keys = list(comps.keys())
    for i in range(0, len(keys), 2):
        left_key = keys[i]
        right_key = keys[i + 1] if i + 1 < len(keys) else ""
        left_val = ", ".join(comps[left_key])
        right_val = ", ".join(comps.get(right_key, []))
        rows.append([
            Paragraph(f"<b>{left_key}:</b> {left_val}", _style(size=9)),
            Paragraph(f"<b>{right_key}:</b> {right_val}", _style(size=9)) if right_key else Paragraph("", _style(size=9)),
        ])
    if rows:
        t = Table(rows, colWidths=[W_main / 2, W_main / 2])
        t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0)]))
        story.append(t)

    # ── Idiomas + Certificações
    story += _section_title("Idiomas", BLUE)
    for lang in dados.get("idiomas", []):
        story.append(_p(f"<b>{lang['idioma']}</b> — {lang['nivel']}", size=9))

    certs = dados.get("certificacoes", [])
    if certs:
        story += _section_title("Certificações", BLUE)
        for c in certs:
            story.append(_p(f"• {c}", size=9))

    # ── Sidebar (desenhado via canvas overlay num segundo passo)
    # Usamos a margem esquerda para colocar conteúdo da sidebar manualmente

    class SidebarCanvas(canvas.Canvas):
        def __init__(self, *args, **kwargs):
            canvas.Canvas.__init__(self, *args, **kwargs)
            self._saved_page_states = []

        def showPage(self):
            self._saved_page_states.append(dict(self.__dict__))
            self._startPage()

        def save(self):
            self._saved_page_states.append(dict(self.__dict__))
            for state in self._saved_page_states:
                self.__dict__.update(state)
                self._draw_sidebar(dados, photo_bytes)
                canvas.Canvas.showPage(self)
            canvas.Canvas.save(self)

        def _draw_sidebar(self, dados, photo_bytes):
            c = self
            # Fundo sidebar
            c.setFillColor(hex_color(BLUE))
            c.rect(0, 0, 5.4 * cm, H, fill=1, stroke=0)

            y = H - 1.5 * cm

            # Foto
            if photo_bytes:
                try:
                    img = _image_reader(photo_bytes)
                    photo_size = 3.5 * cm
                    x_photo = (5.4 * cm - photo_size) / 2
                    if img:
                        c.drawImage(img, x_photo, y - photo_size, photo_size, photo_size, mask="auto")
                    y -= photo_size + 0.4 * cm
                except Exception:
                    pass
            else:
                # Círculo placeholder
                cx = 5.4 * cm / 2
                c.setFillColor(hex_color("3949AB"))
                c.circle(cx, y - 1.5 * cm, 1.5 * cm, fill=1, stroke=0)
                c.setFillColor(white)
                c.setFont("Helvetica-Bold", 20)
                initials = "".join(w[0] for w in dados.get("nome", "").split()[:2]).upper()
                c.drawCentredString(cx, y - 1.7 * cm, initials)
                y -= 3.5 * cm

            y -= 0.3 * cm

            def sb_title(title, y):
                c.setFillColor(hex_color("7986CB"))
                c.setFont("Helvetica-Bold", 8)
                c.drawString(0.4 * cm, y, title.upper())
                c.setStrokeColor(hex_color("7986CB"))
                c.line(0.4 * cm, y - 2, 5 * cm, y - 2)
                return y - 0.5 * cm

            def sb_text(text, y, size=8, color="E8EAF6"):
                c.setFillColor(hex_color(color))
                c.setFont("Helvetica", size)
                # Quebra de linha simples
                words = text.split()
                line = ""
                x0 = 0.4 * cm
                for w in words:
                    if c.stringWidth(line + " " + w, "Helvetica", size) < 4.6 * cm:
                        line = (line + " " + w).strip()
                    else:
                        c.drawString(x0, y, line)
                        y -= size * 1.4
                        line = w
                if line:
                    c.drawString(x0, y, line)
                    y -= size * 1.4
                return y - 0.15 * cm

            # Contacto
            y = sb_title("Contacto", y)
            contactos = [
                dados.get("email", ""),
                dados.get("telefone", ""),
                dados.get("localizacao", ""),
                dados.get("linkedin", ""),
                dados.get("github", ""),
            ]
            for ct in contactos:
                if ct:
                    y = sb_text(ct, y)

            y -= 0.3 * cm

            # Skills
            if dados.get("competencias"):
                y = sb_title("Skills", y)
                all_skills = []
                for vals in dados["competencias"].values():
                    all_skills.extend(vals[:2])
                for sk in all_skills[:12]:
                    y = sb_text(f"• {sk}", y, size=8)

            y -= 0.3 * cm

            # Idiomas
            if dados.get("idiomas"):
                y = sb_title("Idiomas", y)
                for lang in dados["idiomas"]:
                    y = sb_text(f"{lang['idioma']} — {lang['nivel']}", y, size=8)

            _draw_footer(c, dados, "9FA8DA")

    doc.build(story, canvasmaker=SidebarCanvas)
    return buf.getvalue()


# ─────────────────────────────────────────────────────────────────────────────
# TEMPLATE 2 — MODERN (cabeçalho colorido, foto redonda, 2 colunas)
# ─────────────────────────────────────────────────────────────────────────────

def gerar_modern(dados, photo_bytes=None) -> bytes:
    buf = io.BytesIO()
    TEAL = "00897B"
    LIGHT = "E0F2F1"

    class ModernCanvas(canvas.Canvas):
        def __init__(self, *args, **kwargs):
            canvas.Canvas.__init__(self, *args, **kwargs)
            self._saved_page_states = []

        def showPage(self):
            self._saved_page_states.append(dict(self.__dict__))
            self._startPage()

        def save(self):
            self._saved_page_states.append(dict(self.__dict__))
            for state in self._saved_page_states:
                self.__dict__.update(state)
                self._draw_header()
                canvas.Canvas.showPage(self)
            canvas.Canvas.save(self)

        def _draw_header(self):
            c = self
            hdr_h = 6 * cm
            c.setFillColor(hex_color(TEAL))
            c.rect(0, H - hdr_h, W, hdr_h, fill=1, stroke=0)

            # Foto
            photo_x = W - 2.5 * cm - 2.2 * cm
            photo_y = H - hdr_h + 0.6 * cm
            photo_d = 2.2 * cm * 2

            if photo_bytes:
                try:
                    img = _image_reader(photo_bytes)
                    c.saveState()
                    p = c.beginPath()
                    p.circle(photo_x + photo_d / 2, photo_y + photo_d / 2, photo_d / 2)
                    c.clipPath(p, stroke=0)
                    if img:
                        c.drawImage(img, photo_x, photo_y, photo_d, photo_d, mask="auto")
                    c.restoreState()
                except Exception:
                    pass
            else:
                c.setFillColor(hex_color("00695C"))
                c.circle(photo_x + photo_d / 2, photo_y + photo_d / 2, photo_d / 2, fill=1, stroke=0)
                c.setFillColor(white)
                c.setFont("Helvetica-Bold", 22)
                initials = "".join(w[0] for w in dados.get("nome", "").split()[:2]).upper()
                c.drawCentredString(photo_x + photo_d / 2, photo_y + photo_d / 2 - 8, initials)

            # Borda branca ao redor da foto
            c.setStrokeColor(white)
            c.setLineWidth(3)
            c.circle(photo_x + photo_d / 2, photo_y + photo_d / 2, photo_d / 2 + 2, fill=0, stroke=1)

            # Nome e título
            c.setFillColor(white)
            c.setFont("Helvetica-Bold", 22)
            c.drawString(1.5 * cm, H - 2.5 * cm, dados.get("nome", "").upper())
            c.setFont("Helvetica", 13)
            c.drawString(1.5 * cm, H - 3.3 * cm, dados.get("titulo", ""))

            # Contactos em linha
            c.setFont("Helvetica", 8.5)
            ct_line = _join_contacts(dados["email"], dados["telefone"], dados["localizacao"], sep="   ·   ")
            if ct_line:
                c.drawString(1.5 * cm, H - 4.2 * cm, ct_line)

            ln_line = _join_contacts(dados["linkedin"], dados["github"], dados["website"], sep="   ·   ")
            if ln_line:
                c.drawString(1.5 * cm, H - 4.9 * cm, ln_line)
            _draw_footer(c, dados, "4DB6AC")

    doc = SimpleDocTemplate(
        buf, pagesize=A4,
        leftMargin=1.5 * cm, rightMargin=1.5 * cm,
        topMargin=6.5 * cm, bottomMargin=1.5 * cm,
    )

    story = []
    W_col = (W - 3 * cm - 0.5 * cm) / 2

    # Coluna esquerda
    left = []
    left += _section_title("Resumo", TEAL)
    left.append(_p(dados.get("resumo", ""), size=9, color="444444", align=TA_JUSTIFY))
    left += _section_title("Experiência", TEAL)
    for exp in dados.get("experiencia", []):
        left += _exp_entry(exp)

    # Coluna direita
    right = []
    right += _section_title("Formação", TEAL)
    for edu in dados.get("formacao", []):
        right += _edu_entry(edu)

    right += _section_title("Competências", TEAL)
    for cat, skills in dados.get("competencias", {}).items():
        right.append(_p(f"<b>{cat}</b>", size=9, color=TEAL))
        right.append(_p(", ".join(skills), size=8.5, color="555555", space_after=4))

    right += _section_title("Idiomas", TEAL)
    for lang in dados.get("idiomas", []):
        right.append(_p(f"<b>{lang['idioma']}</b> — {lang['nivel']}", size=9))

    certs = dados.get("certificacoes", [])
    if certs:
        right += _section_title("Certificações", TEAL)
        for c in certs:
            right.append(_p(f"• {c}", size=9))

    table = Table(
        [[left, right]],
        colWidths=[W_col, W_col],
    )
    table.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 8),
    ]))
    story.append(table)

    doc.build(story, canvasmaker=ModernCanvas)
    return buf.getvalue()


# ─────────────────────────────────────────────────────────────────────────────
# TEMPLATE 3 — MINIMAL (preto e branco, tipografia limpa)
# ─────────────────────────────────────────────────────────────────────────────

def gerar_minimal(dados, photo_bytes=None) -> bytes:
    buf = io.BytesIO()

    doc = SimpleDocTemplate(
        buf, pagesize=A4,
        leftMargin=2 * cm, rightMargin=2 * cm,
        topMargin=2 * cm, bottomMargin=2 * cm,
    )

    story = []
    W_main = W - 4 * cm

    # Cabeçalho
    story.append(_p(dados.get("nome", "").upper(), size=26, bold=True, color="111111",
                    align=TA_LEFT, space_after=2))
    story.append(_p(dados.get("titulo", ""), size=13, color="555555", space_after=4))
    story.append(_p(_join_contacts(dados["email"], dados["telefone"], dados["localizacao"], dados["linkedin"], dados["github"], dados["website"]), size=8.5, color="666666"))
    story.append(HRFlowable(width=W_main, thickness=1, color=black, spaceBefore=8, spaceAfter=10))

    # Resumo
    story.append(_p(dados.get("resumo", ""), size=9.5, color="333333", align=TA_JUSTIFY, space_after=10))
    story.append(HRFlowable(width=W_main, thickness=0.5, color=hex_color("CCCCCC"), spaceAfter=8))

    # Experiência
    story.append(_p("EXPERIÊNCIA PROFISSIONAL", size=10, bold=True, color="111111", space_after=6))
    for exp in dados.get("experiencia", []):
        row = Table(
            [[
                Paragraph(f"<b>{exp.get('cargo','')}</b>", _style(size=10)),
                Paragraph(exp.get("periodo",""), _style(size=9, color="888888", align=TA_RIGHT)),
            ]],
            colWidths=[W_main * 0.7, W_main * 0.3],
        )
        row.setStyle(TableStyle([("LEFTPADDING",(0,0),(-1,-1),0), ("RIGHTPADDING",(0,0),(-1,-1),0)]))
        story.append(row)
        story.append(_p(exp.get("empresa",""), size=9, color="666666", space_after=2))
        for d in exp.get("descricao", []):
            story.append(_p(f"— {d}", size=9, color="444444"))
        story.append(Spacer(1, 6))

    story.append(HRFlowable(width=W_main, thickness=0.5, color=hex_color("CCCCCC"), spaceAfter=8))

    # Formação + Skills lado a lado
    left_edu = [_p("FORMAÇÃO", size=10, bold=True, color="111111", space_after=6)]
    for edu in dados.get("formacao", []):
        left_edu += _edu_entry(edu)

    right_skills = [_p("COMPETÊNCIAS", size=10, bold=True, color="111111", space_after=6)]
    for cat, skills in dados.get("competencias", {}).items():
        right_skills.append(_p(f"<b>{cat}</b>", size=9))
        right_skills.append(_p(", ".join(skills), size=8.5, color="555555", space_after=4))

    for lang in dados.get("idiomas", []):
        right_skills.append(_p(f"{lang['idioma']} — {lang['nivel']}", size=9))

    tbl = Table([[left_edu, right_skills]], colWidths=[W_main * 0.55, W_main * 0.45])
    tbl.setStyle(TableStyle([("VALIGN",(0,0),(-1,-1),"TOP"),
                              ("LEFTPADDING",(0,0),(-1,-1),0),
                              ("RIGHTPADDING",(0,0),(-1,-1),8)]))
    story.append(tbl)

    def _minimal_on_page(c, _doc):
        _draw_footer(c, dados, "999999")

    doc.build(story, onFirstPage=_minimal_on_page, onLaterPages=_minimal_on_page)
    return buf.getvalue()


# ─────────────────────────────────────────────────────────────────────────────
# TEMPLATE 4 — CREATIVE (cor de destaque, secções em caixas)
# ─────────────────────────────────────────────────────────────────────────────

def gerar_creative(dados, photo_bytes=None) -> bytes:
    buf = io.BytesIO()
    PURPLE = "6A1B9A"
    LIGHT_P = "F3E5F5"

    class CreativeCanvas(canvas.Canvas):
        def __init__(self, *args, **kwargs):
            canvas.Canvas.__init__(self, *args, **kwargs)
            self._saved_page_states = []

        def showPage(self):
            self._saved_page_states.append(dict(self.__dict__))
            self._startPage()

        def save(self):
            self._saved_page_states.append(dict(self.__dict__))
            for state in self._saved_page_states:
                self.__dict__.update(state)
                self._draw_bg()
                canvas.Canvas.showPage(self)
            canvas.Canvas.save(self)

        def _draw_bg(self):
            c = self
            # Faixa superior
            c.setFillColor(hex_color(PURPLE))
            c.rect(0, H - 4.5 * cm, W, 4.5 * cm, fill=1, stroke=0)
            # Triângulo decorativo
            p = c.beginPath()
            p.moveTo(0, H - 4.5 * cm)
            p.lineTo(W * 0.4, H - 4.5 * cm)
            p.lineTo(0, H - 6.5 * cm)
            p.close()
            c.setFillColor(hex_color("7B1FA2"))
            c.drawPath(p, fill=1, stroke=0)

            # Nome
            c.setFillColor(white)
            c.setFont("Helvetica-Bold", 24)
            c.drawString(1.5 * cm, H - 2.2 * cm, dados.get("nome", "").upper())
            c.setFont("Helvetica", 12)
            c.drawString(1.5 * cm, H - 3.1 * cm, dados.get("titulo", ""))

            # Foto
            photo_x = W - 4.5 * cm
            photo_y = H - 4.3 * cm
            photo_r = 1.5 * cm
            if photo_bytes:
                try:
                    img = _image_reader(photo_bytes)
                    c.saveState()
                    p2 = c.beginPath()
                    p2.circle(photo_x, photo_y + photo_r, photo_r)
                    c.clipPath(p2, stroke=0)
                    if img:
                        c.drawImage(img, photo_x - photo_r, photo_y,
                                    photo_r * 2, photo_r * 2, mask="auto")
                    c.restoreState()
                except Exception:
                    pass
            else:
                c.setFillColor(hex_color("7B1FA2"))
                c.circle(photo_x, photo_y + photo_r, photo_r, fill=1, stroke=0)
                c.setFillColor(white)
                c.setFont("Helvetica-Bold", 16)
                initials = "".join(w[0] for w in dados.get("nome", "").split()[:2]).upper()
                c.drawCentredString(photo_x, photo_y + photo_r - 6, initials)

            c.setStrokeColor(white)
            c.setLineWidth(2.5)
            c.circle(photo_x, photo_y + photo_r, photo_r + 2, fill=0, stroke=1)

            # Contactos
            c.setFillColor(hex_color("EDE7F6"))
            c.setFont("Helvetica", 8)
            contacts = [
                ("✉", dados.get("email", "")),
                ("✆", dados.get("telefone", "")),
                ("⌖", dados.get("localizacao", "")),
            ]
            xc = 1.5 * cm
            yc = H - 4 * cm
            for icon, val in contacts:
                if val:
                    c.drawString(xc, yc, f"{icon}  {val}")
                    xc += c.stringWidth(f"{icon}  {val}  ", "Helvetica", 8) + 0.5 * cm

            _draw_footer(c, dados, "B39DDB")

    doc = SimpleDocTemplate(
        buf, pagesize=A4,
        leftMargin=1.5 * cm, rightMargin=1.5 * cm,
        topMargin=5.2 * cm, bottomMargin=1.5 * cm,
    )

    story = []
    W_main = W - 3 * cm

    def creative_section(title):
        style = ParagraphStyle(
            "csec",
            fontSize=10,
            fontName="Helvetica-Bold",
            textColor=hex_color(PURPLE),
            backColor=hex_color(LIGHT_P),
            borderPadding=(4, 6, 4, 6),
            leading=18,
            spaceBefore=8,
            spaceAfter=6,
        )
        return [Paragraph(f"  {title.upper()}  ", style)]

    story += creative_section("Resumo Profissional")
    story.append(_p(dados.get("resumo", ""), size=9.5, color="333333", align=TA_JUSTIFY))

    story += creative_section("Experiência Profissional")
    for exp in dados.get("experiencia", []):
        story += _exp_entry(exp)

    # 2 colunas inferiores
    left = creative_section("Formação") + [e for edu in dados.get("formacao", []) for e in _edu_entry(edu)]
    left += creative_section("Idiomas")
    for lang in dados.get("idiomas", []):
        left.append(_p(f"<b>{lang['idioma']}</b> — {lang['nivel']}", size=9))

    right = creative_section("Competências")
    for cat, skills in dados.get("competencias", {}).items():
        right.append(_p(f"<b><font color='#{PURPLE}'>{cat}</font></b>", size=9))
        for sk in skills:
            right.append(_p(f"• {sk}", size=8.5, color="555555"))
        right.append(Spacer(1, 3))

    certs = dados.get("certificacoes", [])
    if certs:
        right += creative_section("Certificações")
        for c in certs:
            right.append(_p(f"• {c}", size=9))

    tbl = Table([[left, right]], colWidths=[W_main * 0.5, W_main * 0.5])
    tbl.setStyle(TableStyle([("VALIGN",(0,0),(-1,-1),"TOP"),
                              ("LEFTPADDING",(0,0),(-1,-1),0),
                              ("RIGHTPADDING",(0,0),(-1,-1),8)]))
    story.append(tbl)

    doc.build(story, canvasmaker=CreativeCanvas)
    return buf.getvalue()


# ─────────────────────────────────────────────────────────────────────────────
# Normalização — garante que nenhum campo em falta quebra o template
# ─────────────────────────────────────────────────────────────────────────────

def _normalizar(dados: dict) -> dict:
    """Preenche defaults e limpa valores vazios para todos os campos do CV."""
    def s(key, default=""):
        v = dados.get(key, default)
        return str(v).strip() if v else default

    def lst(key):
        v = dados.get(key, [])
        return v if isinstance(v, list) else []

    def dct(key):
        v = dados.get(key, {})
        return v if isinstance(v, dict) else {}

    # Normaliza experiência — garante que todos os sub-campos existem
    experiencia = []
    for exp in lst("experiencia"):
        if not isinstance(exp, dict):
            continue
        experiencia.append({
            "cargo":    str(exp.get("cargo", "")).strip(),
            "empresa":  str(exp.get("empresa", "")).strip(),
            "periodo":  str(exp.get("periodo", "")).strip(),
            "descricao": [str(d).strip() for d in exp.get("descricao", []) if str(d).strip()],
        })

    # Normaliza formação
    formacao = []
    for edu in lst("formacao"):
        if not isinstance(edu, dict):
            continue
        formacao.append({
            "curso":       str(edu.get("curso", "")).strip(),
            "instituicao": str(edu.get("instituicao", "")).strip(),
            "periodo":     str(edu.get("periodo", "")).strip(),
            "detalhes":    str(edu.get("detalhes", "")).strip(),
        })

    # Normaliza competências — remove categorias vazias
    competencias = {}
    for cat, skills in dct("competencias").items():
        if not isinstance(skills, list):
            continue
        clean = [str(sk).strip() for sk in skills if str(sk).strip()]
        if clean:
            competencias[str(cat).strip()] = clean

    # Normaliza idiomas
    idiomas = []
    for lang in lst("idiomas"):
        if not isinstance(lang, dict):
            continue
        idioma = str(lang.get("idioma", "")).strip()
        nivel  = str(lang.get("nivel", "")).strip()
        if idioma:
            idiomas.append({"idioma": idioma, "nivel": nivel})

    # Certificações — filtra vazios
    certificacoes = [str(c).strip() for c in lst("certificacoes") if str(c).strip()]

    return {
        "nome":          s("nome", "Nome Não Informado"),
        "titulo":        s("titulo"),
        "email":         s("email"),
        "telefone":      s("telefone"),
        "localizacao":   s("localizacao"),
        "linkedin":      s("linkedin"),
        "github":        s("github"),
        "website":       s("website"),
        "resumo":        s("resumo"),
        "experiencia":   experiencia,
        "formacao":      formacao,
        "competencias":  competencias,
        "idiomas":       idiomas,
        "certificacoes": certificacoes,
    }


def _join_contacts(*fields, sep="   |   "):
    """Junta campos de contacto ignorando os que estão vazios."""
    return sep.join(f for f in fields if f)


# ─────────────────────────────────────────────────────────────────────────────
# Dispatcher
# ─────────────────────────────────────────────────────────────────────────────

TEMPLATES = {
    "executive": gerar_executive,
    "modern":    gerar_modern,
    "minimal":   gerar_minimal,
    "creative":  gerar_creative,
}

def gerar_cv(dados: dict, template: str = "modern", photo_bytes: bytes = None) -> bytes:
    dados = _normalizar(dados)
    fn = TEMPLATES.get(template, gerar_modern)
    return fn(dados, photo_bytes=photo_bytes)
