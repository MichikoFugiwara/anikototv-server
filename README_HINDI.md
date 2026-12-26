# An!kotoTv Online System — Setup Guide (Hindi)

Isse tum jo episode upload karoge, wo dost ko bhi dikhega.
Teen hisse hain: **Render** (server, free), **MongoDB Atlas** (episode list, free, tumhare paas hai),
**Cloudinary** (video file, free, naya account banana hai, card nahi lagta).

> ⚠️ Koi bhi key/password chat me mat bhejna. Sirf Render ke Environment me daalna hai.

---

## Step 1: Cloudinary account banao (5 minute, mobile se hoga)

1. Browser me kholo:
```
https://cloudinary.com/users/register/free
```
2. Apni Gmail se sign up karo. Card nahi mangega, Free plan chunna.
3. Login ke baad Dashboard par 3 cheezein dikhengi. Note kar lo:
```
Cloud name
API Key
API Secret
```
(API Secret dekhne ke liye "Reveal" / aankh wale button par dabana pad sakta hai.)

**Free limit yaad rakho:** ek video **100 MB tak**, mahine ke 25 credits
(storage + dekhne ki bandwidth milakar lagbhag 25 GB ke aas-paas).
100 MB se badi file ke liye app me direct link ya Telegram link daalna.

## Step 2: Render par server lagao

1. Pehle ye server code GitHub par chahiye. Nina ko bolo, wo
   `ankototv-server` folder tumhare GitHub par daal degi (tumhare bolne par).
2. Render kholo:
```
https://dashboard.render.com
```
3. **New +** → **Web Service** → apna GitHub repo chuno jisme server code hai.
4. Ye settings rakho (copy-paste):
```
Name: ankototv-server
Runtime: Node
Build Command: npm install
Start Command: npm start
Instance Type: Free
```
5. **Environment** wale hisse me ye 5 naam ek-ek karke add karo,
   value saamne daalni hai (value sirf yahin daalna, chat me nahi):
```
ADMIN_CODE
```
Value: apna banaya hua gupt code, jaise koi lamba password. Yehi code app me daaloge. Dost ko mat dena.
```
MONGO_URI
```
Value: tumhara MongoDB Atlas connection string (jo Nina bot me use hota hai, wahi chalega).
MongoDB Atlas me Network Access me `0.0.0.0/0` hona chahiye (bot ke liye pehle se hai).
```
CLOUDINARY_CLOUD_NAME
```
```
CLOUDINARY_API_KEY
```
```
CLOUDINARY_API_SECRET
```
Value: Step 1 wali teen cheezein.
6. **Create Web Service** dabao. 2-4 minute me Live ho jayega.
7. Upar tumhara server link milega, aisa:
```
https://ankototv-server.onrender.com
```
Browser me kholkar dekho, `{"ok":true,...}` dikhna chahiye.

**Render free ki baat:** 15 minute koi na khole to server so jata hai.
Phir pehli baar khulne me lagbhag **1 minute** lagta hai. App me ye likha aayega,
ghabrana mat. Video Cloudinary se chalta hai, wo nahi sota.

## Step 3: App me setting karo (sirf tumhare phone me)

1. Naya APK install karo:
```
An!kotoTv-online.apk
```
Purane app ke upar hi install ho jayega, data nahi mitega.
2. App kholo → neeche **🌐 Episodes** → **⚙ Owner Setting**.
3. Server link daalo (Step 2 wala), phir apna **Admin code** daalo → **Save Karo**.
4. Ab upload wala dabba dikhega. Anime ka naam, episode ka naam likho,
   **Phone se Video Online Upload Karo** dabakar video chuno.
   Upload ka % dikhega. Ho jane par episode online list me aa jayega.

## Step 4: Dost ko do

Dost ko wahi `An!kotoTv-online.apk` bhejo. Use **koi code nahi dena**.
Wo app kholega, **🌐 Episodes** me tumhare saare online episode dikhenge,
dabate hi app ke andar chalenge. Wo upload nahi kar sakta.

## Roz ka kaam

- **Naya episode:** Episodes tab → naam likho → video upload ya link add.
  Anime ke page (detail) se bhi online upload hota hai, episode usi anime ke neeche dikhega.
- **Badi file (100 MB se upar):** video Telegram channel par daalo,
  us post ka link app me "Link Online Add Karo" se daal do.
  Ya kahin aur rakha direct `.mp4` link daal do. List sab ko dikhegi.
- **Delete:** sirf tumhare app me episode ke saamne 🗑 dikhega.
- **Phone wala upload** (purana wala) ab bhi hai, wo sirf tumhe dikhta hai.

## Problem aaye to

| Problem | Matlab |
|---|---|
| "Server se jud nahi paya" | Net band hai, ya server link galat hai, ya Render par service Live nahi hai |
| Pehli baar 1 minute laga | Render free server soya tha, jag gaya. Normal hai |
| "Admin code galat hai" | App wala code aur Render wala `ADMIN_CODE` alag hai |
| Upload 100 MB par ruka | Cloudinary free limit. Link wala tareeka use karo |
| Video nahi chala | MKV/HEVC format app me nahi chalta, MP4 (H.264) rakho |

## Fast cache (Redis) — optional, free

Episode list ab cache hoti hai (60 second), isliye app tez khulta hai.
Naya episode upload/delete karte hi cache saaf ho jata hai, turant dikhta hai.

- **Bina kuch kiye bhi fast hai:** server apni memory me cache rakhta hai.
- **Asli Redis chahiye to** Upstash ka free Redis banao:
```
https://upstash.com
```
  Wahan se mila `rediss://...` wala connection string Render ke
  Environment me is naam se daalo (value sirf Render me, chat/GitHub me kabhi nahi):
```
REDIS_URL
```
- Redis band ho ya galat ho, server rukega nahi — memory cache se chalega.
- Check: server link kholo, `"cache":"redis"` ya `"cache":"memory"` dikhega.


## Security (v19): Argon2id + RBAC + injection rok

Sach baat pehle: is app me **koi login/password nahi hai** aur database
**MongoDB (NoSQL) hai, SQL nahi** — isliye SQL injection yahan lagta hi nahi.
Jo hai, use surakshit kiya hai:

- **Argon2id:** admin code ab Argon2id hash se check hota hai. Chori hua
  hash dekh kar asli code nahi padha ja sakta, aur har guess dheema padta hai.
- **RBAC (role):** bina code = **Viewer** (sirf dekhna), uploader code =
  **Uploader** (upload haan, delete nahi), admin code = **Owner/Admin**
  (upload + delete). Dost ko koi code mat do, wo viewer rahega.
- **NoSQL injection rok:** `$` wale key, object-type value, galat type —
  sab server par reject hote hain. User ka data seedha database query
  me kabhi nahi jata.

### Abhi kuch karna hai? Nahi.
Tumhara purana `ADMIN_CODE` waise hi chalega — server start hote hi use
memory me Argon2id hash bana leta hai, plaintext compare nahi hota.

### Aur surakshit karna ho to (optional, baad me)
Render ke Environment me asli code ki jagah sirf uska Argon2id hash rakho,
phir asli code Render se bhi hat jayega. Naam exact copy-paste:
```
ADMIN_CODE_HASH
```
Value: apne admin code ka Argon2id PHC hash (aisi shakal ka hota hai:
`$argon2id$v=19$m=19456,t=2,p=1$...$...`). Hash banane ke liye Nina ko bolo,
wo bina code chat me liye tareeka bata degi. `ADMIN_CODE_HASH` set hone ke
baad purana wala hata do:
```
ADMIN_CODE
```
Uploader role chahiye to (kisi dost ko sirf upload dena ho, delete nahi),
uska code/hash in naamon se daalo — na daalo to ye role band rehta hai:
```
UPLOADER_CODE_HASH
```
```
UPLOADER_CODE
```
⚠️ Code/hash ki value chat ya GitHub me kabhi mat bhejna, sirf Render me.


## Rate limiting (v20): bots rok
- Per-IP fixed window: reads (episode list/root) **300/min**, auth role check **10/min**, upload/delete/sign **30/min**, video files **600/min**. OPTIONS par limit nahi.
- **5 galat code / 10 minute** par auth 10 minute ke liye block (sahi code bhi tab tak nahi chalega); sahi code par ginti saaf ho jati hai.
- Argon2id verify ek saath max **2** (queue 8), zyada par 429 — bot CPU kha kar server band nahi kar sakta.
- Limit cross = **429** `Too many requests, please wait a bit` + `Retry-After` + `RateLimit-Limit/Remaining/Reset` headers.
- Counter Redis me rehta hai (REDIS_URL ho to), warna server memory me. IP seedha store nahi hota, sirf uska hash key me jata hai.
- Ek hi ghar/office Wi-Fi (NAT) ke peeche kai log ek IP share karte hain — isliye read limit generous rakhi hai taaki asli user na phanse.
- Limit badalni ho to Render env: `RL_READ_PER_MIN`, `RL_AUTH_PER_MIN`, `RL_MUTATE_PER_MIN`, `RL_FILES_PER_MIN`, `RL_AUTH_FAIL_MAX` (number, per minute).


## v30 Chat (2026-12-26)

App ab anime app nahi, Telegram-jaisa chat app hai (original design). Username+password account (Argon2id hash), DM/group/channel, photo/video/file/voice Cloudinary signed upload (100 MB), reply/edit/delete, read ticks, typing/online polling. Purana episodes data DB me untouched hai, app UI me anime nahi dikhta. Naye collections: chat_users, chat_sessions, chat_chats, chat_messages. Koi naya env var nahi chahiye. Push ke baad Render par Manual Deploy zaroori hai (auto-deploy nahi hota).


## v31 Stickers (2026-12-26)

Koi bhi sticker bhej sakta hai (channel me sirf owner, pehle jaisa rule). 6 original sticker packs (Faces, Anime Vibes, Animals, Love, Funny, Party — kul 48, Telegram ke assets nahi), emoji ke saath Stickers tab, Recent aur Saved (favorite) stickers phone par save hote hain, apni image upload karke sticker bana sakte ho (Cloudinary, 100 MB limit), aaye hue sticker ko tap karke Save kar sakte ho. Backend message kind `sticker` hai: built-in sticker sirf known id se, custom sticker sirf https image link se. Koi naya env var/account nahi. Push ke baad Render Manual Deploy zaroori hai; deploy se pehle v31 app se sticker nahi jayega (baaki chat chalegi).

Saath me long-press message menu: Reply, Copy, Copy Link, Save to Gallery (phone gallery ke An!kotoTv folder me), Save to Saved Messages (personal saved chat, chat list me sabse upar), Forward (chat chun kar), Pin/Unpin (chat ke upar pinned bar; channel me sirf owner pin karega), Edit/Delete apne message par. Backend: chat par `pinned` snapshot, `saved` type chat, forward copy par `forwardedFrom`.


## v32 Delete + DP + Birthday (2026-12-26)

Telegram-jaisa delete: message dabaye rakhne par Delete — confirmation dialog me "Also delete for ..." checkbox. Delete for everyone = message database se permanent hard-delete (apni Cloudinary media bhi destroy, agar koi forward copy usi file ko use na kar raha ho), pin/reply quote bhi saaf. Dusre ke message ko sirf apne liye delete kar sakte ho; group/channel owner kisi ka bhi message sabke liye delete kar sakta hai. Multi-select (Select option) se kai message ek saath delete. Chat list me chat dabaye rakhne par ya chat menu se: Clear history (sirf mere liye / sabke liye), Delete chat (DM me dusre ke liye bhi option), group/channel owner ke liye Delete group/channel (sabke liye permanent), member ke liye Leave. Delete ki hui chat naye message par wapas aa jati hai.

Chat screen bottom-anchored hai Telegram ki tarah: naye message neeche aate hain, chat latest message par khulti hai, input neeche fixed hai; upar padh rahe ho to auto-scroll nahi hota, "New messages" button aata hai.

Profile picture: apni DP upload/change/remove (Cloudinary), group/channel DP owner badal sakta hai; DP chat list, header, profile, search aur members me dikhti hai, tap karne par badi dikhti hai. Birthday: profile me date add/edit/remove, "Hide birth year" on ho to dusro ko sirf din-mahina dikhta hai. Koi naya env var/account nahi. Push ke baad Render Manual Deploy zaroori hai; deploy se pehle v32 ke naye delete/DP/birthday server se fail honge (baaki chat chalegi).

## v34 naye features
- Message reactions (❤️👍😂😮😢🔥👏🙏), group/channel polls with voting
- Scheduled messages (time par auto-send; free server soya ho to thoda late ho sakta hai)
- Mute / archive chats, chat folders (All/Personal/Groups/Channels/Unread/Archived)
- Block user, report user/chat/message, draft saving (phone par)
- Link preview, animated GIF stickers, 24h stories/status
- WebRTC voice/video call (signaling polling se; dono ka app open hona chahiye, push notification nahi hai)
- Naye Mongo collections: chat_stories, chat_reports, chat_scheduled, chat_calls
- Koi naya env var / account / card nahi. Deploy ke baad root par version 34.0 aana chahiye.


## v36
Profile page (badi DP, ID, Set Photo/Edit Info/Settings, profile music, personal channel card, mobile privacy, bio/username/birthday), Posts/Archived Posts/Gifts tabs, Account edit page aur Chat Automation auto-reply. Naye collections: chat_posts, chat_gifts.


## v37
Ghost Mode & AyuGram-style settings (original code): don't read messages/stories, don't send online/typing, auto-offline, read-on-interact, alert before story, ghost scheduled delay (12s), local premium emoji status + profile color, deleted/edited message history saving (chat_history collection, media kept when save-media on), regex filters (shared/per-chat, reversed, case-insensitive, hide blocked, import/export JSON), forward options (hide author/caption), peek preview + peek online, in-app notification settings (sound/vibrate/preview), simple replies, open profile by 9-digit ID, message shot, hide counters / hide All Chats folder. Naya collection: chat_history. Koi naya env var / card nahi. Deploy ke baad root par version 37.0 aana chahiye. Push notification (FCM) abhi nahi hai — Firebase keys nahi hain.
