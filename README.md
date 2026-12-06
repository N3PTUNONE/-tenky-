# Účtenky

Webová aplikace (PWA) pro iPhone i Android na ukládání a vyhledávání účtenek.

- **Přidání účtenky:** vyfocení, výběr z fotek, soubor (PDF nebo obrázek, např. uložený z e-mailu), nebo ruční zadání.
- **Automatické rozpoznání:** text se přečte přímo v telefonu (Tesseract, čeština + angličtina; u PDF z e-shopů se text čte rovnou). Aplikace sama doplní prodejce, IČO, datum nákupu, celkovou částku, měnu, položky a kategorii. Vše jde ručně opravit a doplnit poznámku a štítky.
- **Vyhledávání:** stačí napsat cokoli – název zboží, prodejce, částku („2490“ nebo „128,50“), datum, měsíc („březen“), poznámku nebo štítek. Diakritika ani velká písmena nevadí.
- **Záloha:** automaticky na Google Disk do složky „Účtenky“, ruční záloha do souboru, export do CSV (Excel).
- **Offline:** funguje i bez internetu, data jsou uložená v telefonu.

## Instalace na iPhone

1. V **Safari** otevřete adresu aplikace (např. `https://<uživatel>.github.io/uctenky/`).
2. Klepněte na tlačítko **Sdílet** (čtvereček se šipkou) → **Přidat na plochu**.
3. Spouštějte aplikaci vždy z ikony na ploše. (Data uložená v aplikaci na ploše Safari nemaže.)

První rozpoznání textu chvíli trvá (stahuje se ~10 MB jazykových dat), pak už funguje i offline.

**Účtenka z e-mailu:** v Mailu podržte přílohu → *Uložit do Souborů*, pak v aplikaci *+ → Vybrat soubor*.
(Přímé „Sdílet do Účtenky“ iPhone webovým aplikacím nedovoluje. Na Androidu to funguje.)

## Nastavení zálohy na Google Disk (jednorázově, zdarma)

1. Otevřete <https://console.cloud.google.com/> a přihlaste se svým Google účtem.
2. Nahoře **Vybrat projekt → Nový projekt**, název třeba „Uctenky“ → Vytvořit.
3. **APIs & Services → Library**, vyhledejte **Google Drive API** → **Enable**.
4. **APIs & Services → OAuth consent screen** (Google Auth Platform):
   - Typ uživatelů **External**, název aplikace „Účtenky“, váš e-mail.
   - V části **Audience / Test users** přidejte svůj Gmail.
   - V části **Data access** přidejte oprávnění `.../auth/drive.file`.
5. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Typ **Web application**.
   - **Authorized JavaScript origins:** adresa webu bez cesty, např. `https://<uživatel>.github.io`.
   - Vytvořit a zkopírovat **Client ID** (končí `.apps.googleusercontent.com`).
6. V aplikaci **⚙️ Nastavení → Google Client ID** vložit, **Uložit** a **Připojit Google Disk**.

Client ID není tajné heslo, je v pořádku, že je uložené v aplikaci.
Přihlášení ke Googlu platí hodinu. Když vyprší, aplikace ukáže lištu „Záloha čeká“ – stačí na ni klepnout.

## Bezpečnost

- Účtenky jsou uložené jen ve vašem telefonu a na vašem Google Disku. Žádný jiný server je nevidí.
- Rozpoznávání textu běží v telefonu, nic se neposílá ven.
- Aplikace má na Disku oprávnění `drive.file`: vidí jen soubory, které sama vytvořila, ne zbytek Disku.
- Stránka má přísnou bezpečnostní politiku (CSP): může mluvit jen se sebou a s Googlem.
- Kdo zná adresu aplikace, uvidí jen prázdnou aplikaci, ne vaše data.
- Doporučení: zapněte si u Google účtu dvoufázové ověření a mějte na iPhonu zámek obrazovky.

## Pro vývojáře

Čisté HTML/CSS/JS bez sestavování. Knihovny jsou ve `vendor/` (tesseract.js 7, pdf.js 5, licence Apache 2.0).

```bash
npx http-server -p 8080       # spuštění lokálně
node --test tests/*.mjs       # testy rozpoznávání a vyhledávání
```

Android APK lze později vytvořit zabalením této PWA (Bubblewrap / PWABuilder, TWA).
