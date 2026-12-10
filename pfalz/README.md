# שגיא בפאלץ

אפליקציית ווב בעברית לטלפון, לטיול המשפחתי לפאלץ, לריין ולהיידלברג, 10–13 בדצמבר 2026.
אפשר להתקין אותה כאפליקציה במסך הבית, והיא עובדת גם בלי קליטה.

**כתובת:** https://avshisagi.github.io/avatar-selector-demo/pfalz/

- **היום:** שעון גרמניה, התחנה הבאה, התוכנית של היום והנהג
- **מסלול:** 4 ימים שאפשר לערוך, עם ✓/✕ על מה שעשינו או ויתרנו
- **מקומות:** ריינגאו, פאלץ והיידלברג, עם תמונות, ניווט ב-Waze/Maps ומועדפים
- **אוכל ויין:** מנות ומשקאות מקומיים
- **הזמנות:** הדירה, הטיסות, הרכב, כל הכתובות, וקודי ההזמנות שנשמרים רק במכשיר
- **כלים:** קופה משותפת עם התחשבנות, ממיר אירו/שקל, כרטיסים בגרמנית, חירום וצ׳קליסט

`app.html` הוא קובץ המקור, והוא גם הגרסה שמפורסמת כ-artifact ב-Claude.
`./build.sh` בונה ממנו את `index.html` עם manifest, אייקונים ו-service worker (`sw.js`).
קודי ההזמנות לא נמצאים בקוד, כי האתר ציבורי.

## Updates for everyone who installed the app

Each installed copy reads `version.json` when it opens and whenever it comes back to the screen. If the number there is higher than `APP_VERSION` in `app.html`, a bar appears at the top with an "עדכון" button. Tapping it reloads the new version; saved data on the phone (kitty, checkmarks, codes) stays.

To publish a fix:
1. Change `app.html` and raise `APP_VERSION` (for example `"1.2"`).
2. Put the same number and a short Hebrew note in `version.json`.
3. Run `sh build.sh` and push. GitHub Pages serves it within a minute or two.

If `sw.js` changes, also raise its `VERSION` (`pfalz-v3`, …).

## Photos

Every place and dish shows a fixed photo from Wikimedia Commons (`PHOTO` in `app.html`), loaded on the phone and saved for offline use the first time the app opens with internet. If a photo can't load (for example inside the Claude artifact, which blocks outside images), the hand-drawn illustration stays. Credits with links to each file's author and licence are in the Tools tab.

## Trip journal (version 1.3)

A "יומן" tab and a "＋ רגע" button on every screen. Everything is kept on the phone in IndexedDB (no server, no cost):
- Moments: a voice recording (up to a minute), a sentence, a mood, and photos. Each one gets the time, the current stop of the plan and, if allowed, the phone's location.
- "תמונות מהגלריה": pick all of the day's photos; the app reads the time and GPS written in each photo, assigns it to a stop, hides near-identical shots, and picks the best ones (8/15/30 a day).
- Two modes: automatic, or an evening summary (photos, text, the moment of the day) at a chosen time. "לקבע" freezes a day.
- The daily story plays the chosen photos in trip order with captions, the day's voice notes and generated music.
- "שליחת היום" shares the text and up to 10 photos; "שמירת גיבוי" makes one HTML file with the whole journal.
