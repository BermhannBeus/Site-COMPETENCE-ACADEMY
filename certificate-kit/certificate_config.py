"""Tout sa ki ka chanje san touche lojik la."""
NAVY = (0, 13, 76)
WHITE = (255, 255, 255)

ISSUER_LOCATION = None   # ex: "Arcahaie, Haiti" -> pa itilize nan design aktyèl la

TEXT = {
    "tagline":   "Quality Professional Training for the Future",
    "title":     "Certificate of Participation",
    "subtitle":  "This certificate is proudly presented to",
    "intro":     "has successfully completed, with distinction and rigor, the intensive and specialized {duration} training program in:",
    "delivered": ("Delivered by the experts of ", "COMPETENCE ACADEMY", " from {start} to {end}."),
    "delivered_same_day": ("Delivered by the experts of ", "COMPETENCE ACADEMY", " on {end}."),
    "paragraph": ("Throughout this immersive and highly demanding course, the recipient successfully completed the practical modules, "
                  "demonstrating an exceptional ability to learn and immediately apply cutting-edge technical skills. "
                  "This certificate attests to their professionalism, determination and operational readiness."),
    "witness":   "In witness whereof, this certificate is issued to serve and to be relied upon for all lawful purposes.",
    "issued":    "Issued on {date}",
    "cap_left":  "General Director",
    "cap_mid":   "CEO",
    "cap_right": "President & Director General",
    "auth_label": "Authentication Code:",
    "valid_label": "Validation No.:",
}
CODE_PREFIX = "CA"
# 10 px "ekran" lè sètifika a afiche 1200 px laj  ->  4191/1200 * 10 = 35 px sou kanva a
CODE_FONT_PX_ON_SCREEN = 10
SCREEN_REFERENCE_WIDTH = 1200
