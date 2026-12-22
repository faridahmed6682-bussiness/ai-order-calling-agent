# 📞 AI Order Calling Agent

বাংলাদেশি e-commerce-এর জন্য অর্ডার কনফার্মেশন অটো-কল সিস্টেম (IVR)।

## কীভাবে কাজ করে
1. ওয়েবসাইটে অর্ডার আসলে `POST /api/orders` — সঙ্গে সঙ্গে কাস্টমারকে কল যাবে।
2. বাংলা ভয়েস: “অর্ডার কনফার্ম করতে **১** চাপুন, বাতিল করতে **২** চাপুন।”
3. **১ চাপলে** → অর্ডার `confirmed` + WhatsApp কনফার্ম মেসেজ + Facebook **Purchase** event (Meta Conversions API, `event_id` = order id, duplicate হবে না)।
4. **২ চাপলে** → `cancelled`, Purchase event যাবে **না**।
5. কল না ধরলে / কিছু না চাপলে → `no_response` তালিকায় জমা; dashboard থেকে আবার কল বা manually confirm করা যাবে (সর্বোচ্চ ৩ বার auto attempt)।

## সত্যি কথা: খরচ
কোড ফ্রি, কিন্তু **আসল কল ফ্রি নয়**। বাংলাদেশি নম্বরে কল পৌঁছাতে paid voice provider লাগবে
(যেমন Talkify Interactive Calls API — তাদের পেজে Starter ৳২,৫০০ ও Growth ৳৫,০০০ দুই রকম তথ্য আছে, কেনার আগে portal-এ যাচাই করুন; কল/TTS খরচ আলাদা)।
Provider ছাড়া অ্যাপ **mock mode**-এ চলবে: কল/WhatsApp/Purchase শুধু log হবে, আসল কিছু যাবে না।
“৩৩ পয়সা/মিনিট” সাধারণত শুধু wholesale call rate — মাসিক fee, TTS, VAT আলাদা।

## চালানো
```bash
npm test          # 19 tests
npm start         # http://localhost:3000  (dashboard)
```
Env: `.env.example` দেখুন। Production-এ অবশ্যই `API_KEY` + `WEBHOOK_SECRET` সেট করুন।

## API
| Route | কাজ |
|---|---|
| `POST /api/orders` | অর্ডার তৈরি + অটো কল (`x-api-key` header) |
| `GET /api/orders?status=no_response` | তালিকা |
| `POST /api/orders/:id/confirm\|cancel\|retry` | manual action |
| `POST /webhook/call-result` | provider callback `{orderId,eventId,digit:"1"\|"2"}` বা `{result:"no_answer"}` — HMAC `x-signature: sha256=...`, idempotent |
| `GET /` | Bengali dashboard (phone-friendly) |
| `GET /health` | health + mock mode কিনা |

## Production: Talkify কল চালু করা
1. Talkify portal-এ plan (Interactive Calls আছে এমন) + call credit যাচাই করুন।
2. Render → service → **Environment**-এ `TALKIFY_API_KEY` বসান (key কখনো chat/git-এ নয়;
   chat-এ paste হয়ে থাকলে portal থেকে **Roll/rotate** করে নতুন key বসান)।
3. Talkify portal-এ webhook endpoint যোগ করুন:
   `https://ai-order-calling-agent.onrender.com/webhook/talkify`
   ওই webhook secret Render-এ `TALKIFY_WEBHOOK_SECRET` নামে বসান।
   এটা না বসালে webhook 503 দেবে — কল গেলেও ১/২-এর result order-এ আসবে না।
4. `GET /health`-এ `"callProvider":"talkify","mockCall":false` দেখলে production mode।
   তারপর নিজের নম্বরে test order দিয়ে ১/২ চেপে যাচাই করুন — test call ছাড়া proven নয়।

অ্যাপ Talkify-তে `POST /api/v1/outbound/call` (`X-API-Key`) পাঠায়:
`{phone:"8801…", template, variables, dtmfOptions:{"1":"Confirm","2":"Cancel"}, externalId:"<orderId>:attempt<N>"}`।
Retry-তে নতুন attempt externalId যায়, তাই আবার dial হয়।
Base address বদলাতে হলে `TALKIFY_API_BASE_URL` env বসান (default `https://app.talkify.com.bd`)।

## Production: Infobip কল চালু করা (বিকল্প provider)
1. Render Environment-এ বসান: `CALL_PROVIDER=infobip`, `INFOBIP_API_KEY`,
   `INFOBIP_BASE_URL` (portal-এর account base URL), `INFOBIP_FROM_NUMBER`
   (account-এর numeric caller ID, `+` ছাড়া), `INFOBIP_WEBHOOK_SECRET`
   (Render Generate), `PUBLIC_URL=https://ai-order-calling-agent.onrender.com`।
   একটা বাদ থাকলে কল dial-ই হবে না, dashboard-এ কারণ দেখাবে।
   `CALL_PROVIDER` না বসালে আগের মতো Talkify-ই আগে চলবে — শুধু Infobip key
   বসালেই provider বদলাবে না।
2. অ্যাপ Infobip-তে `POST /tts/3/advanced` (`Authorization: App <key>`) পাঠায়:
   বাংলা TTS + `maxDtmf:1`, ফলাফল delivery report হয়ে
   `POST /webhook/infobip`-এ আসে (per-attempt HMAC token ছাড়া 503/401, fake confirm হবে না; secret নিজে কখনো URL-এ যায় না)।
3. ⚠️ সৎ সীমা: Infobip account-এ phone verification rejected + free trial
   exited + balance US$0 থাকলে **আসল কল যাবে না** — funding, sender number,
   দরকার হলে Infobip support দিয়ে verification ঠিক করতে হবে। Bengali voice
   (`bn`) portal-এর Get Voices দিয়ে যাচাই বাকি; না মিললে `INFOBIP_LANGUAGE` বদলান।
   নিজের নম্বরে test call + ১/২ চাপা ছাড়া proven নয়।

Generic provider fallback: Talkify/Infobip key না থাকলে `CALL_PROVIDER_URL` + `CALL_PROVIDER_KEY`-এ
POST যাবে `{to, orderId, script, confirmDigit:"1", cancelDigit:"2", webhookUrl}`,
ফলাফল `POST /webhook/call-result`-এ।
WhatsApp: `WHATSAPP_API_URL/KEY` (official template/BSP)। Meta: `META_PIXEL_ID` + `META_CAPI_TOKEN`।
এগুলো না থাকলে confirm হলেও WhatsApp/Purchase শুধু log হবে।

## Deploy
Render free: `render.yaml` আছে — repo connect করলেই deploy। ⚠️ Free tier-এ disk ephemeral,
`data/orders.json` restart-এ মুছতে পারে; production-এ persistent disk/DB লাগবে।

## নিরাপত্তা
Webhook HMAC, API key, duplicate event/order প্রতিরোধ, final order আর বদলায় না,
cancel-এ কখনো Purchase নয় — সব test দিয়ে যাচাই করা।
