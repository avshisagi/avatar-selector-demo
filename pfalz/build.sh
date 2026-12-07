#!/bin/sh
# Builds index.html (the installable app for GitHub Pages) from app.html (the same page that is published as a Claude artifact).
# Adds: manifest, home-screen icons, full-screen mode on iPhone, and the offline service worker.
set -e
cd "$(dirname "$0")"
HEAD='<link rel="manifest" href="manifest.webmanifest">\
<meta name="theme-color" content="#5a1526">\
<meta name="mobile-web-app-capable" content="yes">\
<meta name="apple-mobile-web-app-capable" content="yes">\
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\
<meta name="apple-mobile-web-app-title" content="שגיא בפאלץ">\
<link rel="apple-touch-icon" href="apple-touch-icon.png">\
<link rel="icon" type="image/png" sizes="192x192" href="icon-192.png">'
SW='<script>if("serviceWorker" in navigator\&\&location.protocol==="https:"){addEventListener("load",()=>{navigator.serviceWorker.register("./sw.js").catch(()=>{})})}</script>'
sed -e "s|</head>|$HEAD\\
</head>|" -e "s|</body>|$SW\\
</body>|" app.html > index.html
echo "index.html built"
