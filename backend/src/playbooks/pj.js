"use strict";

/**
 * Ritual sales playbook for client pj, step by step.
 *
 * Each step is a message the operator sends and the customer replies that lead
 * on from it. {{portal_date}}, {{next_portal_date}}, {{slots_left}} and
 * {{balance_day}} fill from the portal settings; any other {{...}} is typed by
 * the operator before the message goes into the box.
 */
module.exports = {
 "id": "ritual",
 "title": "Ritual",
 "start": "s1",
 "lanes": [
  {
   "title": "Ritual: ප්‍රධාන මාර්ගය",
   "steps": [
    "s1",
    "r1",
    "r2",
    "r3",
    "r7",
    "r4",
    "r5",
    "s6"
   ]
  },
  {
   "title": "Customer ගේ ප්‍රශ්න",
   "steps": [
    "n1",
    "u1",
    "u2",
    "u3",
    "p1",
    "h1",
    "g1",
    "j1",
    "w1",
    "t1",
    "t2",
    "c1",
    "m1",
    "b2",
    "r6"
   ]
  },
  {
   "title": "Follow-up",
   "steps": [
    "f1",
    "f2"
   ]
  }
 ],
 "steps": {
  "s1": {
   "auto": true,
   "title": "Bot ගේ පළමු පණිවිඩය (auto)",
   "when": "Bot එක automatically යවනවා. ඔයා යවන්න එපා. Customer reply කළාම පහළින් ගැළපෙන එක තෝරන්න.",
   "text": "ආයුබෝවන්, පුරාණ ජෝතීර්වේදය වෙත සාදරයෙන් පිළිගන්නවා 🙏\n\nඅපිට හැමෝගෙම සම්බන්ධ හරිගස්සන්න බැහැ. ඒ නිසා මුලින්ම නොමිලේ බලනවා ඔයාගේ සම්බන්ධය හරිගස්සන්න පුළුවන්ද කියලා. පුළුවන් නම් විතරයි අපි පිළියම කරන්නේ.\n\nපිළියම රු. 5,000යි, එකම ගෙවීමයි. ඔයාට එන්න ඕන නෑ, අපිම කරලා photos / videos එවනවා.\n\n⏳ පිළියම කරන්නේ portal දවස්වල විතරයි. එක portal දවසකට ගන්නේ 5 දෙනයි.\n\nපටන් ගන්න, මේ ටික එවන්න:\n1. ඔයාගේ සහ එයාගේ නම් සහ උපන් දින\n2. ගැටලු පටන් අරන් කොච්චර කල්ද?\n3. අන්තිම රණ්ඩුව / අන්තිම message එක මොකක්ද? (කෙටියෙන්)\n4. තුන්වෙනි කෙනෙක් ඉන්නවද?\n\nලැබුණු ගමන් බලලා ප්‍රතිඵලය එවන්නම් 🙏",
   "note": "\"ප්‍රතිඵලය එවන්නම්\" කියලා පොරොන්දු වෙලා තියෙන්නේ. ඒ නිසා උත්තර ආපු ගමන් (දවල් නම් පැයක් ඇතුළත) පරීක්ෂා ප්‍රතිඵලය එක්කම r1 යවන්න. උපන් දින නැත්නම් r1 එකේම අහන්න, වෙනම message එකකින් නෙවෙයි.",
   "next": [
    {
     "label": "විස්තර එව්වා, අවුරුද්දක් ඇතුළත",
     "to": "r1"
    },
    {
     "label": "අවුරුද්දකට වඩා පරණයි",
     "to": "n1"
    },
    {
     "label": "මුලින්ම මිල ඇහුවා",
     "to": "p1"
    },
    {
     "label": "මේක ඇත්තද / කොහොමද වෙන්නේ",
     "to": "h1"
    },
    {
     "label": "උත්තර නෑ",
     "to": "f1"
    }
   ]
  },
  "n1": {
   "title": "අවුරුද්දකට වඩා පරණයි",
   "when": "ගැටලුව පටන් අරන් අවුරුද්දකට වඩා නම්. මුලින්ම අයිතිකාරයාගෙන් අහන්න. බෑ කිව්වොත් විතරක් මේක යවන්න. පුළුවන් කිව්වොත් r1.",
   "text": "Api baluwa dr 🙏 Aththa kiyannam, me welawe oyala dennage sambandaya ritual ekakin hadanna puluwan thathwayaka na. E nisa api oyagen salli ganne na.\n{{අයිතිකාරයා කියන උපදෙස, තියෙනවනම්}}",
   "note": "මේ අයට ritual එක විකුණන්න එපා. මේ තීරණය ගන්නේ අයිතිකාරයා විතරයි.",
   "next": [
    {
     "label": "අයිතිකාරයා පුළුවන් කිව්වා",
     "to": "r1"
    },
    {
     "label": "මුලට",
     "to": "s1"
    }
   ]
  },
  "p1": {
   "title": "මිල මුලින්ම ඇහුවොත්",
   "when": "ප්‍රශ්නය කියන්න කලින් මිල ඇහුවොත්",
   "text": "Ritual එක රු. 5,000යි 🙏 ඔයාගේ ප්‍රශ්නය කිව්වොත්, ඒකට අපි කරන දේ හරියටම කියන්නම්.",
   "next": [
    {
     "label": "ප්‍රශ්නය කිව්වා",
     "to": "r1"
    },
    {
     "label": "මිල වැඩියි",
     "to": "m1"
    },
    {
     "label": "උත්තර නෑ",
     "to": "f1"
    }
   ]
  },
  "h1": {
   "title": "කොහොමද වෙන්නේ?",
   "when": "Ritual එක කොහොමද කරන්නේ කියලා ඇහුවොත්",
   "text": "ඔයාගේ නමයි උපන් දිනයයි අරගෙන, ඔයාගේ ප්‍රශ්නයට ගැළපෙන ritual එක portal දවසක අපිම කරනවා 🙏 ඔයාට එන්න ඕන නෑ. Ritual එකේ photos / videos ඔයාට එවනවා.\nමුලින්ම ඔයාගේ ප්‍රශ්නය කියන්න.",
   "next": [
    {
     "label": "ප්‍රශ්නය කිව්වා",
     "to": "r1"
    },
    {
     "label": "විශ්වාස නෑ වගේ",
     "to": "t1"
    }
   ]
  },
  "r1": {
   "title": "Ritual එක ඉදිරිපත් කරන්න",
   "when": "Bot message එකට customer විස්තර එව්වට පස්සේ. මුලින්ම පොරොන්දු වුණ පරීක්ෂා ප්‍රතිඵලය. ගෙවපු chats වල හැඩය: \"Puluwan dr\" → කරන දේ එක පේළියකින් → දිනය + slots → නම් + bank.",
   "text": "Hari dr 🙏 Api oyala dennage wisthara baluwa. Gataluwa patan arn {{customer කියපු කාලය, උදා: masa 3}} nisa, meka hadanna puluwan level eke thawama thiyenne. {{customer ට ඕන දේ එයාගේ වචනෙන්, උදා: Eyawa aye oya lagata genna ganna one neda}}.\nApi ritual ekak haraha oyala dennage bad energy clean karala, attraction eka aye naturally build wenna ida denawa. Meka washi gurukamak newe.\n\n• Ritual eka {{portal_date}} portal dawase ude 4.30–10 athara api karanawa. Oyata enna one na, dan mukuth karanna one na.\n• Photos / videos edama ewanawa. Guardian angel message eka dawas 3k athulata.\n• Sampurna gana 5000i. Wena mukuth gewanna na.\n\nPortal dawasakata api ganne 5 denai. {{portal_date}} ekata thawa {{slots_left}} denai.\nEnawanam oyala dennage namayi birthday ekayi ewanna 👇",
   "note": "මේක යැව්ව ගමන්ම \"ගෙවීම් විස්තර\" quick reply එක යවන්න. ඉක්මනට ගෙවපු අයට දිනය, slots, bank එකම වෙලාවේ ලැබුණා. PDF එක යවන්නේ \"කොහොමද කරන්නේ\" ඇහුවොත් විතරයි, මේ පණිවිඩය වෙනුවට නෙවෙයි. Slots ඔක්කොම පිරිලා නම් \"Slot පිරුණා\" පියවර.",
   "next": [
    {
     "label": "විස්තර එව්වා",
     "to": "r2"
    },
    {
     "label": "Slots පිරිලා",
     "to": "u1"
    },
    {
     "label": "100%ක් වෙනවද?",
     "to": "g1"
    },
    {
     "label": "Join වෙන්න පුළුවන්ද / කවදාද?",
     "to": "j1"
    },
    {
     "label": "මම මොනවද කරන්න ඕන?",
     "to": "w1"
    },
    {
     "label": "විශ්වාස නෑ / බොරුද?",
     "to": "t1"
    },
    {
     "label": "කලින් කරපු අයට කතා කරන්න පුළුවන්ද?",
     "to": "t2"
    },
    {
     "label": "Call එකකින් කියන්න",
     "to": "c1"
    },
    {
     "label": "පඩි / සල්ලි ලැබෙන්නේ පස්සේ",
     "to": "u2"
    },
    {
     "label": "සල්ලි නෑ / වැඩියි",
     "to": "m1"
    },
    {
     "label": "හිතලා කියන්නම්",
     "to": "f1"
    }
   ]
  },
  "g1": {
   "title": "100%ක් වෙනවද?",
   "when": "ප්‍රතිඵලය sure ද කියලා ඇහුවොත්. ඇත්ත කියන්න.",
   "text": "අපි 100% කියලා පොරොන්දු වෙන්නේ නෑ 🙏 එහෙම කියන කෙනෙක් ඉන්නවනම් ඒක ඇත්ත නෙවෙයි.\nඅපි පොරොන්දු වෙන්නේ ritual එක සම්පූර්ණයෙන්ම, හරියට කරලා, ඒකේ photos / videos ඔයාට එවන එක. අපෙන් කරගත්ත අය එවපු පණිවිඩ කීපයක් මෙන්න.",
   "note": "\"ගොඩක් අයට success\" කියලා sure විදිහට කියන්න එපා. ඇත්ත screenshots 2ක් යවන්න.",
   "next": [
    {
     "label": "විස්තර එව්වා",
     "to": "r2"
    },
    {
     "label": "හිතලා කියන්නම්",
     "to": "f1"
    }
   ]
  },
  "j1": {
   "title": "Join වෙන්න පුළුවන්ද?",
   "when": "කවදාද කරන්නේ, join වෙන්න පුළුවන්ද කියලා ඇහුවොත්",
   "text": "Ritual එක කරන්නේ portal දවසක, උදේ 4.30–10 අතර 🙏 ඊළඟ portal දවස {{portal_date}}. ඔයාට එන්න හෝ join වෙන්න ඕන නෑ. Photos / videos එදාම ඔයාට එවනවා.",
   "next": [
    {
     "label": "විස්තර එව්වා",
     "to": "r2"
    },
    {
     "label": "මම මොනවද කරන්න ඕන?",
     "to": "w1"
    }
   ]
  },
  "w1": {
   "title": "මම මොනවද කරන්න ඕන?",
   "when": "Customer කරන්න ඕන දේ ඇහුවොත්",
   "text": "දැනට ඔයා කරන්න ඕන කිසිම දෙයක් නෑ 🙏 ඔක්කොම අපි කරනවා. පූජා බඩු, වට්ටි, පලතුරු ඔක්කොම අපි ගන්නවා.\nRitual එකෙන් පස්සේ කරන්න පුංචි දේවල් ටිකක් කියනවා. ලොකු වියදම් තියෙන දේවල් නෙවෙයි.",
   "next": [
    {
     "label": "විස්තර එව්වා",
     "to": "r2"
    },
    {
     "label": "හිතලා කියන්නම්",
     "to": "f1"
    }
   ]
  },
  "t1": {
   "title": "විශ්වාස නෑ",
   "when": "මේක ඇත්තද, බොරුද කියලා සැක නම්",
   "text": "ඇත්තටම අහන්න ඕන ප්‍රශ්නයක් 🙏 මෙන්න අපෙන් ritual කරගත්ත අය එවපු ඇත්ත පණිවිඩ කීපයක් (නම් සහ numbers අපි වහලා). හැමෝගෙම privacy එක අපි රකිනවා. ඔයාගේ විස්තරත් එහෙමමයි.",
   "note": "මේ පණිවිඩයෙන් පස්සේ customer ගේ ප්‍රශ්නයට ගැළපෙන screenshots 2ක් යවන්න. ගොඩක් යවන්න එපා.",
   "next": [
    {
     "label": "විස්තර එව්වා",
     "to": "r2"
    },
    {
     "label": "තවම හිතනවා",
     "to": "f1"
    }
   ]
  },
  "t2": {
   "title": "කලින් අයට කතා කරන්න",
   "when": "කලින් ritual කරගත්ත අයගේ number ඉල්ලුවොත්",
   "text": "හැමෝගෙම privacy එක රකින්න අපි පොරොන්දු වෙලා තියෙන නිසා කාගෙවත් number දෙන්න බෑ 🙏 ඔයාගේ විස්තරත් අපි කාටවත් දෙන්නේ නෑ.\nඒ වෙනුවට, අපෙන් කරගත්ත අය එවපු ඇත්ත පණිවිඩ මෙන්න (නම් වහලා).",
   "next": [
    {
     "label": "විස්තර එව්වා",
     "to": "r2"
    },
    {
     "label": "හිතලා කියන්නම්",
     "to": "f1"
    }
   ]
  },
  "c1": {
   "title": "Call එකකින් කියන්න",
   "when": "Call කරන්න කියලා ඉල්ලුවොත්",
   "text": "මම voice note එකකින් කෙටියෙන් කියන්නම් 🙏",
   "note": "මේකෙන් පස්සේ තත්පර 30කට අඩු voice note එකක් යවන්න. ඒකේ කියන්න ඕන තුනයි: අපි මොනවද කරන්නේ, කවදාද, කීයද.",
   "next": [
    {
     "label": "විස්තර එව්වා",
     "to": "r2"
    },
    {
     "label": "තවම හිතනවා",
     "to": "f1"
    }
   ]
  },
  "m1": {
   "title": "සල්ලි නෑ",
   "when": "දැන් සල්ලි නෑ, වැඩියි කිව්වොත්",
   "text": "කමක් නෑ 🙏 දැන් අමාරු නම් බලෙන් කරන්න එපා. ඔයාට පහසු වෙලාවක message එකක් දාන්න. අපි ඉන්නවා.",
   "note": "මිල අඩු කරන්න එපා. මේ කෙනාට follow-up එකයි (හෙට). ඊට පස්සේ නවත්තන්න.",
   "next": [
    {
     "label": "Follow-up",
     "to": "f1"
    }
   ]
  },
  "u1": {
   "title": "Slot පිරුණා",
   "when": "ඊළඟ portal දවසේ slots 5ම paid වෙලා නම්. ඇත්තටම පිරුණොත් විතරයි.",
   "text": "{{portal_date}} portal දවසේ slots ඔක්කොම පිරුණා 🙏 ඊළඟ portal දවස {{next_portal_date}}. ඔයාට ඒකට slot එකක් වෙන් කරන්නද?",
   "note": "Slip එව්වට පස්සේ slots පිරිලා නම්, ඒ කෙනාට ඊළඟ portal දවසේ පළමු slot එක දෙන්න. සල්ලි ආපහු ඉල්ලුවොත් දෙන්න.",
   "next": [
    {
     "label": "ඔව්",
     "to": "r2"
    },
    {
     "label": "එච්චර බලන් ඉන්න බෑ",
     "to": "f1"
    }
   ]
  },
  "u2": {
   "title": "පඩි ලැබෙන්නේ පස්සේ: commitment",
   "when": "\"පඩි 25ට\", \"සල්ලි හොයාගෙන\" වගේ කිව්වොත් විතරයි. මුළු 5,000ම ගෙවන්න පුළුවන් අයට මේක කියන්න එපා.",
   "text": "Kamak na dr 🙏 Slot eka oyata thiyaganna dan Rs. 2,000k commitment ekak dala tiyanna. Ithuru 3,000 {{balance_day}} wenakota dannam. Commitment eka aapahu denne na, mokada api oyata slot eka wenkaranawa.\nEhema baha nam, oyata salli labena dawasata passe ena portal dawasa {{next_portal_date}}. Eke list ekata dannam, salli labena dawase mama mathak karannam.",
   "note": "Commitment එක ලැබෙනකම් slot එක වෙන් නෑ. ලැබුණාම slot list එකේ \"2,000 ✓, balance ඉතුරුයි\" කියලා ලියන්න. Commitment එක ආපහු දෙන්නේ නෑ. ඒක ගෙවන්න කලින්ම පැහැදිලිව කියන්න (පණිවිඩයේ තියෙනවා), පස්සේ කියන්න එපා. Calendar reminder එකක් දාන්න.",
   "next": [
    {
     "label": "2,000 slip එව්වා",
     "to": "r3"
    },
    {
     "label": "ඊළඟ portal දවසට",
     "to": "u3"
    },
    {
     "label": "උත්තර නෑ",
     "to": "f1"
    }
   ]
  },
  "u3": {
   "title": "ඉතුරු මුදල / පඩි දවසේ මතක් කිරීම",
   "when": "Commitment දාපු අයට: ritual එකට දවසකට කලින්. ඊළඟ portal දවසට දාපු අයට: එයා කියපු සල්ලි ලැබෙන දවසේ උදේ.",
   "text": "Ayubowan dr 🙏 {{portal_date}} portal dawasata oyage nama list eke tiyenawa. {{ඉතුරු 3,000 / 5,000}} dala slip eka ewanna, oyage slot eka confirm karannam.",
   "note": "Bank quick reply එකත් ආයෙ යවන්න. උත්තර නැත්නම් හෙට f1.",
   "next": [
    {
     "label": "Slip එව්වා",
     "to": "r3"
    },
    {
     "label": "උත්තර නෑ",
     "to": "f1"
    }
   ]
  },
  "r2": {
   "title": "ගෙවීම",
   "when": "විස්තර ලැබුණට පස්සේ",
   "text": "ස්තූතියි 🙏 ගෙව්වට පස්සේ slip එකේ photo එකක් මෙතනට එවන්න. {{portal_date}} portal දවසේ slots වෙන් වෙන්නේ slip එක ලැබෙන පිළිවෙළට 🙏 Slip එක ලැබුණ ගමන් ඔයාගේ slot එක confirm කරනවා.",
   "note": "මුලින්ම saved \"ගෙවීම් විස්තර\" quick reply එක යවන්න. එතකොට Commercial Bank එක විතරයි. ඊට පස්සේ මේ පණිවිඩය.",
   "next": [
    {
     "label": "Slip එව්වා",
     "to": "r3"
    },
    {
     "label": "වෙන bank එකක් ඕන (BOC / People's)",
     "to": "b2"
    },
    {
     "label": "Slip එනකොට slots පිරිලා",
     "to": "u1"
    },
    {
     "label": "පඩි ලැබුණාම ගෙවන්නම් (දිනයක් කිව්වා)",
     "to": "u2"
    },
    {
     "label": "පස්සේ ගෙවන්නම්",
     "to": "f1"
    },
    {
     "label": "උත්තර නෑ",
     "to": "f1"
    }
   ]
  },
  "b2": {
   "title": "වෙන bank එකක්",
   "when": "Commercial නෙවෙයි, වෙන bank එකක් ඕන නම්",
   "text": "හරි 🙏 ලංකා බැංකුවෙන් (BOC) ගෙවන්න පුළුවන්. Account විස්තර මෙන්න.",
   "note": "මේකෙන් පස්සේ BOC account quick reply එක යවන්න.",
   "next": [
    {
     "label": "Slip එව්වා",
     "to": "r3"
    },
    {
     "label": "උත්තර නෑ",
     "to": "f1"
    }
   ]
  },
  "r3": {
   "title": "Ritual එක පටන් ගන්නවා",
   "when": "Slip එක ලැබුණ ගමන්",
   "text": "Slip එක ලැබුණා, ස්තූතියි 🙏 {{portal_date}} portal දවසේ ඔයාගේ slot එක confirm කළා. Ritual එක එදා උදේ කරනවා. කලින් දවසේ මතක් කරනවා, ritual එකේ photos / videos එදාම මෙතනට එවනවා. විශ්වාසයෙන් ඉන්න.",
   "note": "දැන්ම CRM එකේ Paid කරන්න. Slot list එකේ නම ලියන්න.",
   "next": [
    {
     "label": "Portal දවසට කලින් දවස",
     "to": "r7"
    }
   ]
  },
  "r7": {
   "title": "කලින් දවසේ මතක් කිරීම",
   "when": "Portal දවසට කලින් දවසේ හවස. ගෙවලා දවස් ගාණක් බලන් ඉන්න අයට මේක වැදගත්.",
   "text": "ආයුබෝවන් 🙏 හෙට උදේ ඔයාගේ ritual එක කරනවා. {{customer හෙට කරන්න ඕන දේ, තියෙනවනම්}}\nRitual එක ඉවර වුණ ගමන් photos / videos එවනවා.",
   "next": [
    {
     "label": "Ritual දවස",
     "to": "r4"
    }
   ]
  },
  "r4": {
   "title": "Ritual දවසේ proof",
   "when": "Portal දවසේ, ritual එක ඉවර වුණ ගමන් (උදේ 10ට කලින්)",
   "text": "ඔයාගේ ritual එක අද උදේ සම්පූර්ණයෙන්ම කළා 🙏 මෙන්න photos / videos. ඔයාගේ guardian angel message එක දවස් 3ක් ඇතුළත එවනවා.",
   "next": [
    {
     "label": "සති 2කින්",
     "to": "r5"
    }
   ]
  },
  "r5": {
   "title": "සති 2කින් අහන්න",
   "when": "Ritual එක ඉවර වෙලා සති 2කින් පස්සේ",
   "text": "ආයුබෝවන් 🙏 Ritual එක ඉවර වෙලා දවස් කීපයක් ගියා. දැන් කොහොමද? මොනවා හරි වෙනසක් දැනුණද?",
   "next": [
    {
     "label": "හොඳයි කිව්වා",
     "to": "s6"
    },
    {
     "label": "තවම වෙනසක් නෑ",
     "to": "r6"
    }
   ]
  },
  "s6": {
   "title": "ස්තූතියි + අත්දැකීම",
   "when": "Customer සතුටු නම්",
   "text": "ඔයාට උදව්වක් වුණා නම් අපිට ලොකු සතුටක් 🙏 ඔයාගේ අත්දැකීම පොඩි පණිවිඩයකින් කියන්න පුළුවන්ද?\nඔයා කැමති නම් විතරක්, නම සහ number වහලා අනිත් අයට පෙන්නන්නම්.",
   "next": [
    {
     "label": "මුලට",
     "to": "s1"
    }
   ]
  },
  "r6": {
   "title": "තවම වෙනසක් නෑ",
   "when": "වෙනසක් නෑ කිව්වොත්. ආයෙ විකුණන්න එපා.",
   "text": "කියපු එකට ස්තූතියි 🙏 සමහර වෙලාවට වෙනස් වෙන්න කාලය යනවා. ඔයාට කතා කරන්න ඕන දෙයක් තියෙනවනම් ඕනම වෙලාවක message එකක් දාන්න.",
   "note": "මේ වෙලාවේ තවත් ritual එකක් විකුණන්න එපා. අයිතිකාරයාට කියන්න.",
   "next": [
    {
     "label": "මුලට",
     "to": "s1"
    }
   ]
  },
  "f1": {
   "title": "Follow-up: හෙට",
   "when": "උත්තර නැත්නම්, හෝ \"හිතලා කියන්නම්\" කිව්වොත්. අද ආයෙ message කරන්න එපා.",
   "text": "ආයුබෝවන් 🙏 ඊයේ කතා කරපු එක ගැන හිතුවද?\n{{portal_date}} portal දවසට දැන් ඉතුරු slots {{slots_left}}යි. මොනවා හරි අහන්න තියෙනවනම් අහන්න.",
   "note": "Slots ගාන අද list එකෙන් බලලා ලියන්න. ඊයේ කිව්ව ගානම කොපි කරන්න එපා.",
   "next": [
    {
     "label": "ආයෙ කතා කළා",
     "to": "r1"
    },
    {
     "label": "උත්තර නෑ",
     "to": "f2"
    }
   ]
  },
  "f2": {
   "title": "Follow-up: දවස් 3කින්",
   "when": "හෙට follow-up එකටත් උත්තර නැත්නම්. මේක අන්තිම එක.",
   "text": "ඔයාගේ ප්‍රශ්නයට උදව් කරන්න අපි තවමත් ලෑස්තියි 🙏 ඔයාට පහසු වෙලාවක message එකක් දාන්න.",
   "note": "මේකෙන් පස්සේ නවත්තන්න. තවත් message කරන්න එපා.",
   "next": [
    {
     "label": "ආයෙ කතා කළා",
     "to": "r1"
    },
    {
     "label": "මුලට",
     "to": "s1"
    }
   ]
  }
 }
};
