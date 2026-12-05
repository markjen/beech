import './hud.css';

import { registerNavLayer } from '../input/focusNav';

const ICONS = {
  edit: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 17 9-9a5 5 0 0 1 6-5l-3 3 2 2 3-3a5 5 0 0 1-5 6l-9 9a2.1 2.1 0 0 1-3-3Z"/></svg>`,
  help: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 8a4 4 0 1 1 6 3.5c-1.5 1-2 1.7-2 3.5M12 19h.01"/></svg>`,
  home: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 11 9-7 9 7M5.5 9v11h13V9M10 20v-6h4v6"/></svg>`,
  profile: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3"/><path d="M5 20v-2a7 5 0 0 1 14 0v2"/></svg>`,
  castleRound: `<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="6" rx="6" ry="2.5"/><path d="M6 6v12a6 2.5 0 0 0 12 0V6"/></svg>`,
  castleSquare: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 7 7-3 7 3-7 3zM5 7v11l7 3 7-3V7M12 10v11"/></svg>`,
  undo: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7H5V3" /><path d="M5.6 7.2A8 8 0 1 1 4.3 14" /></svg>`,
  redo: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 7h4V3" /><path d="M18.4 7.2A8 8 0 1 0 19.7 14" /></svg>`,
  wave: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 14c2.5 0 2.5-3 5-3s2.5 3 5 3 2.5-3 5-3 2.5 3 5 3" /><path d="M2 19c2.5 0 2.5-3 5-3s2.5 3 5 3 2.5-3 5-3 2.5 3 5 3" opacity=".55"/></svg>`,
  calm: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 13h18" /><path d="M5 18h14" opacity=".55"/></svg>`,
  dig: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.5 5.5l3 3 1.8-1.8a2.1 2.1 0 0 0-3-3z" /><path d="M17 7l-6 6" /><path d="M9 11l4 4-3.5 3.5c-1.5 1.5-4 1.8-5 1.5-.3-1 0-3.5 1.5-5z" /></svg>`,
  build: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 18.5h19" /><path d="M3 18.5C6.5 18.5 8 10 12.5 9c3.5-.7 5.5 5.5 8.5 9.5" /><path d="M12.5 9c-.8 3 .5 6.2 2.5 9.5" opacity=".55"/><path d="M15.2 12.2c1.4-1.6 3-1.4 5.3 2.3" opacity=".55"/></svg>`,
  smooth: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11" /><path d="M5 14h14" /><path d="M5.5 14v5.5M9.8 14v5.5M14.2 14v5.5M18.5 14v5.5" /><path d="M12 11l-3 3M12 11l3 3" opacity=".55"/></svg>`,
  chair: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4l3 9h7" /><path d="M10 13l-2 7M17 13l2 7" /><path d="M5 13h14" opacity=".55"/></svg>`,
  diorama: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l8 4.5-8 4.5-8-4.5z" /><path d="M4 8.5V14l8 4.5 8-4.5V8.5" /><path d="M12 13v5.5" /></svg>`,
  bag: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9h14l-1.2 10.5a1.5 1.5 0 0 1-1.5 1.3H7.7a1.5 1.5 0 0 1-1.5-1.3z" /><path d="M9 9V7a3 3 0 0 1 6 0v2" /></svg>`,
  gift: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 8.5h17v2.5h-17z" /><path d="M5.5 11h13v8.5h-13z" /><path d="M12 8.5V19.5" /><path d="M12 8.5C9.5 8.5 8 7.5 8 6c0-1.6 2-2 4 2.5zM12 8.5c2.5 0 4-1 4-2.5 0-1.6-2-2-4 2.5z" /></svg>`,
  rock: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 18.5l2.2-6.3 4.6-4.4 5.6 1.1 3.6 4.4 1 5.2z" /><path d="M10.3 7.8l1.4 5.2 4.2-3.9M11.7 13l-6-0.8" opacity=".55"/></svg>`,
  driftwood: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 15.5c4-1.8 10-3.2 18-4" /><path d="M3.6 18.2c4.4-1.6 10.4-3 17-3.9" /><path d="M3 15.5l.6 2.7M21 11.5l-.4 2.8" /><path d="M12 13.6l2.5-3.6" opacity=".55"/></svg>`,
  shell: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5L4 10a8.5 8.5 0 0 1 16 0z" /><path d="M12 19.5L8.2 6.3M12 19.5l3.8-13.2M12 19.5V5.2" opacity=".55"/><path d="M10 19.5h4" /></svg>`,
  seaglass: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 14.5l2.5-6 6.5-2 4 4.5-1.5 6-6.5 2.5z" /><path d="M8.5 8.5l3 4 5.5-2M11.5 12.5L11 19" opacity=".55"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 8.5h10l-1 11a2 2 0 0 1-2 1.7h-4a2 2 0 0 1-2-1.7z" /><path d="M9.5 8.5V6.8a1.5 1.5 0 0 1 1.5-1.5h2a1.5 1.5 0 0 1 1.5 1.5v1.7M5 8.5h14" /><path d="M10.5 12v5M13.5 12v5" opacity=".55"/></svg>`,
  seaweed: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21c-2-3.5-2-7 0-10.5S14 4 12 3" /><path d="M7 20.5c-1.5-3-1-6.5 1-9.5M17 20.5c1.5-3 1-6.5-1-9.5" opacity=".55"/><path d="M12 10.5c-1-1.5-1-3 0-4.5" opacity=".55"/></svg>`,
  cowrie: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5L4 10a8.5 8.5 0 0 1 16 0z" /><path d="M12 19.5L8.2 6.3M12 19.5l3.8-13.2M12 19.5V5.2" opacity=".55"/><path d="M10 19.5h4" /></svg>`,
  flag: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 21V3.5" /><path d="M7 4l11 3.5L7 11" /><path d="M4 21h6" opacity=".55"/></svg>`,
  // footprints: a trail of prints, alternating left and right down the path
  footprints: `<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="9" cy="6" rx="2.2" ry="3.2" transform="rotate(-12 9 6)" /><ellipse cx="15" cy="11" rx="2.2" ry="3.2" transform="rotate(12 15 11)" /><ellipse cx="9" cy="16.5" rx="2.2" ry="3.2" transform="rotate(-12 9 16.5)" /><ellipse cx="15" cy="21" rx="2.2" ry="3.2" transform="rotate(12 15 21)" opacity=".55"/></svg>`,
  left: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6l-6 6 6 6" /></svg>`,
  right: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 6l6 6-6 6" /></svg>`,
  claw: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 3h16" /><path d="M12 3v6" /><path d="M12 9l-4 3.5 1 3M12 9l4 3.5-1 3" /><circle cx="12" cy="18.5" r="2.5" /></svg>`,
  vending: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="2.5" width="14" height="19" rx="2" /><path d="M8 6h8v6H8z" /><circle cx="10.2" cy="9" r="1.4" /><circle cx="13.8" cy="9" r="1.4" /><path d="M8 18.5h8" /></svg>`,
  // Week 1 vending set: the shapes reuse their kind's drawing; the tint
  // (itemIcon, below) is what sets them apart in the bag.
  'pink-shell': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19.5L4 10a8.5 8.5 0 0 1 16 0z" /><path d="M12 19.5L8.2 6.3M12 19.5l3.8-13.2M12 19.5V5.2" opacity=".55"/><path d="M10 19.5h4" /></svg>`,
  'blue-seaglass': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 14.5l2.5-6 6.5-2 4 4.5-1.5 6-6.5 2.5z" /><path d="M8.5 8.5l3 4 5.5-2M11.5 12.5L11 19" opacity=".55"/></svg>`,
  pebble: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 18.5l2.2-6.3 4.6-4.4 5.6 1.1 3.6 4.4 1 5.2z" /><path d="M10.3 7.8l1.4 5.2 4.2-3.9M11.7 13l-6-0.8" opacity=".55"/></svg>`,
  'spiral-conch': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 13.5c3-5 9-7.5 17-6.5-1.5 5.5-6 10-12.5 10.5-2.5.2-4.5-1.5-4.5-4z" /><path d="M8 11.5c2 .5 3 2.5 2.5 5M12.5 9.5c1.5 1 2 3 1.5 5.5" opacity=".55"/></svg>`,
  'gold-sanddollar': `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 6.5v3.5M12 12l3.5-2M12 12l-3.5-2M12 12l2.2 3.6M12 12l-2.2 3.6" opacity=".6"/></svg>`,
  'sunset-starfish': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.4 6.2 6.6.4-5.1 4.2 1.7 6.4L12 16.4 6.4 20l1.7-6.4L3 9.4l6.6-.4z" /></svg>`,
  'green-bottle': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 15.5l9-9 2.5.5 2-2 2 2-2 2 .5 2.5-9 9a2 2 0 0 1-2.8 0l-2.2-2.2a2 2 0 0 1 0-2.8z" /><path d="M8 13l3 3" opacity=".55"/></svg>`,
  nautilus: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 12m-5.5 0a5.5 5.5 0 1 1 5.5 5.5 3.5 3.5 0 1 1-3.5-3.5 2 2 0 1 1 2 2" opacity=".6"/></svg>`,
  // Week 2 vending set: each is the only item of its kind, so the icon
  // is the kind's drawing; the tint (itemIcon, below) sets it apart.
  'beach-ball': `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5c-3.5 3-3.5 14 0 17M12 3.5c3.5 3 3.5 14 0 17" opacity=".55"/></svg>`,
  sandals: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4.5c-2.2 0-3.2 2.5-3.2 7.5s1 7.5 3.2 7.5 3.2-2.5 3.2-7.5-1-7.5-3.2-7.5z" /><path d="M16 4.5c-2.2 0-3.2 2.5-3.2 7.5s1 7.5 3.2 7.5 3.2-2.5 3.2-7.5-1-7.5-3.2-7.5z" /><path d="M5 10.5h6M13 10.5h6" opacity=".55"/></svg>`,
  bucket: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9h12l-1.2 10.2a1.5 1.5 0 0 1-1.5 1.3H8.7a1.5 1.5 0 0 1-1.5-1.3z" /><path d="M6.5 9a5.5 5.5 0 0 1 11 0" /></svg>`,
  conch: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 13.5c3-5 9-7.5 17-6.5-1.5 5.5-6 10-12.5 10.5-2.5.2-4.5-1.5-4.5-4z" /><path d="M8 11.5c2 .5 3 2.5 2.5 5M12.5 9.5c1.5 1 2 3 1.5 5.5" opacity=".55"/></svg>`,
  sanddollar: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 6.5v3.5M12 12l3.5-2M12 12l-3.5-2M12 12l2.2 3.6M12 12l-2.2 3.6" opacity=".6"/></svg>`,
  starfish: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.4 6.2 6.6.4-5.1 4.2 1.7 6.4L12 16.4 6.4 20l1.7-6.4L3 9.4l6.6-.4z" /></svg>`,
  bottle: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 15.5l9-9 2.5.5 2-2 2 2-2 2 .5 2.5-9 9a2 2 0 0 1-2.8 0l-2.2-2.2a2 2 0 0 1 0-2.8z" /><path d="M8 13l3 3" opacity=".55"/></svg>`,
  // Claw prizes: each is the only item of its kind, so the icon is the
  // kind's drawing; the tint (itemIcon, below) sets it apart.
  coral: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21v-5" /><path d="M12 16c-2-1.5-3.5-3.5-4-6M12 16c2-1.5 3.5-3.5 4-6M12 16V7" /><path d="M8 10l-2-2M16 10l2-2" opacity=".55"/></svg>`,
  coconut: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><circle cx="9.5" cy="10" r="1" /><circle cx="14.5" cy="9.5" r="1" /><circle cx="12" cy="14" r="1" opacity=".6"/></svg>`,
  hand: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 12.5V5.8a1.4 1.4 0 0 1 2.8 0V11" /><path d="M10.8 10.5V4.4a1.4 1.4 0 0 1 2.8 0v6.1" /><path d="M13.6 10.6V5.6a1.4 1.4 0 0 1 2.8 0v6.4" /><path d="M16.4 9.4a1.4 1.4 0 0 1 2.8 0V14a7 7 0 0 1-7 7h-.6a6 6 0 0 1-4.7-2.3L4 15.4a1.5 1.5 0 0 1 2.2-2l1.8 1.8" /></svg>`,
  dozer: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 17.5h11" /><circle cx="5.5" cy="17.5" r="2" /><circle cx="11.5" cy="17.5" r="2" /><path d="M4 15.5v-4h6l2 4" /><path d="M6.5 11.5V8.5h3" /><path d="M14 15.5l4-1.5M18 10v8l3 1" /></svg>`,
  blade: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 14h18" /><path d="M12 14V6" /><path d="M9 9l3-3 3 3" /></svg>`,
  vacuum: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 4h3l4 13" /><path d="M9 8.5l3.5-1 2.2 7.2-3.5 1z" /><circle cx="11.5" cy="18.5" r="2" /><path d="M13.5 19.5h6.5v-2l-3.5-1.5h-3.8" /></svg>`,
  deckchair: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 20l4.5-9.5L17 5" /><path d="M8.5 15h8l2.5 5" /><path d="M10.5 10.5c2 1 4 3 6 4.5" opacity=".55"/></svg>`,
  beach: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 16.5c3.5-3 15.5-3 19 0" /><path d="M2.5 19.5c3-1.4 6-1.4 9.5 0s6.5 1.4 9.5 0" opacity=".55"/><path d="M12 13V6" /><path d="M12 6c-2.8 0-5 1.5-6 3.5h12C17 7.5 14.8 6 12 6z" /></svg>`,
  'crab-treat': `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="14.5" r="3" /><circle cx="15.5" cy="15" r="2.5" /><circle cx="12.5" cy="10" r="2.5" /><path d="M6 19c3.5-1 8.5-1 12 0" opacity=".55" /></svg>`,
  pier: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 9.5h20" /><path d="M2 7v2.5M8 7v2.5M14 7v2.5M20 7v2.5" /><path d="M5 9.5V20M11 9.5V20M17 9.5V20" /><path d="M2 16c2-1 3.5-1 5 0s3 1 5 0 3.5-1 5 0 3 1 5 0" opacity=".55"/></svg>`,
  'pet-crab': `<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="12" cy="14" rx="5.5" ry="3.8" /><path d="M8 11L6 7.5M16 11l2-3.5M6.5 14L3.5 15.5M6.8 16L4 18M17.5 14l3 1.5M17.2 16l2.8 2" /><circle cx="10" cy="9.5" r="1" /><circle cx="14" cy="9.5" r="1" /></svg>`,
  'pet-sandpiper': `<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="11" cy="12" rx="5" ry="3.4" /><circle cx="16" cy="9" r="2" /><path d="M18 9.2l4 .9M10 15.4l-.6 4.6M12.5 15.4l.5 4.6M6.2 11.3L3 10" /></svg>`,
  'pet-octopus': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 12a5 5 0 0 1 10 0v1H7z" /><circle cx="10" cy="11" r=".9" /><circle cx="14" cy="11" r=".9" /><path d="M8 13c-1 2-3 3-4 3M10 13.5c-.3 2.2-1.2 4-2.5 5M14 13.5c.3 2.2 1.2 4 2.5 5M16 13c1 2 3 3 4 3" /></svg>`,
  'pet-seal': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 16c3-1 6-1 10-1.5 2.5-.3 4-1.7 4.5-4.5" /><circle cx="18.5" cy="8.5" r="2.6" /><path d="M4 16c3 1.6 8 1.8 11 .5M8 17.6l-1.5 2M3 16l-1.5-1.5M3 16l-1 1.8" /><circle cx="19.3" cy="8" r=".6" /></svg>`,
  'pet-turtle': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 14a7 5 0 0 1 14 0z" /><path d="M9 11l1.5 3M15 11l-1.5 3M12 9.2V14" opacity=".6" /><circle cx="20.5" cy="13" r="1.6" /><path d="M7 14.5l-2 3M17 14.5l2 3M4 13.5l-2-.5" /></svg>`,
  'pet-dolphin': `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 14c4-5 10-6 15-3l3 .5-2.5 1.5c-1 2.6-4 4.5-8 4.5-3 0-5.5-1-7.5-3.5z" /><path d="M11 9.5l1.5-3.5 1.5 4M6 16.5l-2.5 2.5 3-.6" /><circle cx="16.3" cy="12" r=".6" /></svg>`,
  parasol: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11a9 7 0 0 1 18 0z" /><path d="M12 11v10M12 4v1" /><path d="M9 11c0-3 1.2-5.5 3-6.5 1.8 1 3 3.5 3 6.5" opacity=".55"/></svg>`,
  umbrella: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11a9 7 0 0 1 18 0z" /><path d="M12 11v8" /><path d="M12 19c0 1.8-3 1.8-3 0" /><path d="M9 11c0-3 1.2-5.5 3-6.5 1.8 1 3 3.5 3 6.5" opacity=".55"/></svg>`,
  surfboard: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5c3 3 3.6 9.5 2.2 15.5L12 21.5 9.8 18C8.4 12 9 5.5 12 2.5z" /><path d="M10 12h4" opacity=".55"/><path d="M4 21.5h16" /></svg>`,
  sandcastle: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20h18" /><path d="M5 20v-8h3v-2h2v2h4v-2h2v2h3v8" /><path d="M9 20v-4h6v4" /><path d="M12 10V4l3 1.2L12 6.4" /></svg>`,
  beachhut: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10l9-6 9 6" /><path d="M5 9v10h14V9" /><path d="M10 19v-6h4v6" /><path d="M5 21v-2M19 21v-2" opacity=".55"/></svg>`,
  lighthouse: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 21l1-12h3l1 12z" /><path d="M10 7h4v2h-4zM11 5l1-1.5L13 5" /><path d="M4 6l4 1.5M20 6l-4 1.5" opacity=".55"/><path d="M10.2 14h3.6" opacity=".55"/></svg>`,
  tikitorch: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22V10" /><path d="M9.5 10h5l-.8-2.5h-3.4z" /><path d="M12 7.5c-1.8-1.5-.6-3.5 0-5 .6 1.5 1.8 3.5 0 5z" /></svg>`,
  // Shop centrepieces: each is the only item of its kind, so the icon
  // is the kind's drawing; the tint (itemIcon, below) sets it apart.
  palmtree: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 21V10" /><path d="M11 10C7 8.5 4.5 6 4 3.5c3 0 5.5 1.5 7 4M11 10c1-3.5 3.5-6 7-6.5-.5 3-2.5 5.5-6 6.5M11 10c-2.5-1-5-1-7.5.5 2 1.5 5 2 7.5.5M11 10c2.5-1 5.5-.5 8 1.5-2.5 1-5.5.5-8-1.5" opacity=".55"/></svg>`,
  lifeguardtower: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 21l1.5-9M17 21l-1.5-9" /><path d="M7 12h10" /><path d="M8.5 12V6h7v6" /><path d="M7 6h10l-1-2.5h-8z" /><path d="M10.5 12l-3 4.5M13.5 12l3 4.5" opacity=".55"/></svg>`,
  bonfire: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 13c-2.5-2-1-5 0-7 .8 2 2.5 4.5 0 7z" /><path d="M5 17.5h14" /><path d="M7 17.5l5-4 5 4" opacity=".55"/><path d="M4 20.5h16" /></svg>`,
  hammock: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4v16M19 4v16" /><path d="M5 8c2 4 12 4 14 0" /><path d="M5 8c2 6 12 6 14 0" opacity=".55"/></svg>`,
  towel: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="7" width="18" height="10" rx="1.5" /><path d="M7 7v10M17 7v10" opacity=".55"/></svg>`,
  share: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11" /><path d="M7.5 8 12 3.5 16.5 8" /><path d="M5 12.5v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></svg>`,
  trophy: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 4h9v5a4.5 4.5 0 0 1-9 0z" /><path d="M7.5 6H4.5c0 3 1.3 4.5 3.4 4.8M16.5 6h3c0 3-1.3 4.5-3.4 4.8" opacity=".55"/><path d="M12 13.5V17M8.5 20.5h7M9.5 20.5l.6-3.5h3.8l.6 3.5" /></svg>`,
  mail: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="6" width="17" height="12.5" rx="2" /><path d="M4 7l8 6.2L20 7" /></svg>`,
  bell: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5a6 6 0 0 0-6 6v3.5l-1.5 3h15L18 13V9.5a6 6 0 0 0-6-6z" /><path d="M10 19a2.2 2.2 0 0 0 4 0" /></svg>`,
  compass: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /><path d="M12 3.5v1.5M12 19v1.5M3.5 12h1.5M19 12h1.5" opacity=".55"/></svg>`,
  menu: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 3-.6 2.2-2 .9-2-.9-2 3.5 1.7 1.5v2.4l-1.7 1.5 2 3.5 2-.8 2 .9L10 20h4l.6-2.3 2-.9 2 .8 2-3.5-1.7-1.5v-2.4l1.7-1.5-2-3.5-2 .9-2-.9L14 3z"/><circle cx="12" cy="11.5" r="3"/></svg>`,
  eye: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" /><circle cx="12" cy="12" r="2.8" /></svg>`,
  close: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" /></svg>`,
  down: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9.5l5.5 5.5 5.5-5.5" /></svg>`,
  up: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 14.5L12 9l5.5 5.5" /></svg>`,
  store: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5l1.5-5h13l1.5 5" /><path d="M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0" /><path d="M5.5 12v8h13v-8" /><path d="M10 20v-4.5h4V20" opacity=".55"/></svg>`,
  inbox: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 13.5l2.2-7.3a1.5 1.5 0 0 1 1.4-1.1h8.8a1.5 1.5 0 0 1 1.4 1.1l2.2 7.3" /><path d="M4 13.5V18a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 18v-4.5h-4.5l-1 2h-5l-1-2z" /></svg>`,
  reverse: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l7 4-7 4-7-4z" /><path d="M5 7.5v5l7 4 7-4v-5" /><path d="M12 11.5v5" opacity=".55"/><path d="M4.5 19.5c4 1.6 11 1.6 15 0" /><path d="M17.2 17.6l2.3 1.9-2.7 1.2" /></svg>`,
  eyeOff: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18" /><path d="M10.6 6.2A9.7 9.7 0 0 1 12 6c6 0 9.5 6 9.5 6a16.5 16.5 0 0 1-3.2 3.8M6.5 8.5A16 16 0 0 0 2.5 12s3.5 6 9.5 6a9.6 9.6 0 0 0 3.7-.7" /></svg>`,
};

export type IconName = keyof typeof ICONS;

/** Stroke colour for a prize item's icon, so it doesn't read as its free kind in the bag. */
export const ITEM_ICON_TINT: Record<string, string> = {
  'pink-shell': '#e8437a',
  'blue-seaglass': '#1f6fb8',
  pebble: '#5a5f6b',
  'spiral-conch': '#d94f30',
  'gold-sanddollar': '#b8860b',
  'sunset-starfish': '#e84a7a',
  'green-bottle': '#0f7a4d',
  nautilus: '#c97e5a',
  'beach-ball': '#e8443a',
  sandals: '#2f8f7a',
  bucket: '#2f8fd0',
  coral: '#c73e2e',
  coconut: '#6b4a2f',
  palmtree: '#3f8f4f',
  lifeguardtower: '#d8473b',
  bonfire: '#ff8c2e',
  hammock: '#e86a5a',
  towel: '#2f8f7a',
};

export function icon(name: IconName, tint?: string): string {
  const svg = ICONS[name] ?? ICONS.bag;
  return tint ? svg.replace('<svg ', `<svg style="color:${tint}" `) : svg;
}

/** An item's icon, tinted when the item has its own look. */
export function itemIcon(id: string): string {
  return icon(id as IconName, ITEM_ICON_TINT[id]);
}

export interface HudHandlers {
  undo(): void;
  redo(): void;
}

/** One tool in the dirt flyout (dig, build up, smooth, flatten, vacuum, bulldozer, castles). */
export interface DirtDef {
  id: string;
  icon: IconName;
  label: string;
  /** start a new group (a hairline above it) */
  sep?: boolean;
}

/**
 * The controls over the canvas: the palm button in the lower right opens
 * the rail above it (three groups of buttons in one
 * frosted pill), with Undo directly above the palm, which turns into a ×
 * that closes it all again. The dirt tools fan out in a flyout to the left
 * of the rail.
 */
export class Hud {
  readonly root: HTMLDivElement;
  readonly undoBtn: HTMLButtonElement;
  readonly palmBtn: HTMLButtonElement;
  /** the bottom-right column: the rail, Undo, the palm */
  readonly stack: HTMLDivElement;
  readonly rail: HTMLDivElement;
  readonly flyout: HTMLDivElement;
  readonly dirtBtn: HTMLButtonElement;
  private readonly groups: HTMLDivElement[] = [];
  private pressTimer = 0;
  private longPressed = false;
  private isOpen = false;

  constructor(parent: HTMLElement, private readonly h: HudHandlers) {
    this.root = document.createElement('div');
    this.root.className = 'hud';
    parent.appendChild(this.root);

    this.stack = document.createElement('div');
    this.stack.className = 'hud-stack';
    this.root.appendChild(this.stack);

    this.rail = document.createElement('div');
    this.rail.className = 'hud-rail';
    this.rail.id = 'hud-rail';
    this.rail.setAttribute('role', 'toolbar');
    this.rail.setAttribute('aria-label', 'Tools');
    this.rail.setAttribute('aria-orientation', 'vertical');
    for (let i = 0; i < 3; i++) {
      const g = document.createElement('div');
      g.className = 'hud-rail-group';
      this.groups.push(g);
      this.rail.appendChild(g);
    }

    this.flyout = document.createElement('div');
    this.flyout.className = 'hud-flyout';
    this.flyout.setAttribute('role', 'radiogroup');
    this.flyout.setAttribute('aria-label', 'Dirt tools');
    this.rail.appendChild(this.flyout);

    this.dirtBtn = this.button('dozer', 'Dirt', 'hud-btn hud-tool');
    this.dirtBtn.dataset.act = 'dirt';
    this.dirtBtn.setAttribute('aria-controls', 'hud-flyout');
    this.flyout.id = 'hud-flyout';

    this.undoBtn = this.button('undo', 'Undo (hold to redo)', 'hud-btn hud-undo');
    this.palmBtn = this.button('palmtree', 'Open the toolbar', 'hud-btn hud-palm');
    this.palmBtn.dataset.act = 'palm';
    this.palmBtn.setAttribute('aria-expanded', 'false');
    this.palmBtn.setAttribute('aria-controls', 'hud-rail');
    this.stack.append(this.rail, this.undoBtn, this.palmBtn);

    this.undoBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.longPressed = false;
      this.undoBtn.classList.add('pressed');
      this.pressTimer = window.setTimeout(() => {
        this.longPressed = true;
        this.flash(this.undoBtn, 'redo');
        this.h.redo();
      }, 480);
    });
    const release = (fire: boolean) => {
      window.clearTimeout(this.pressTimer);
      this.undoBtn.classList.remove('pressed');
      if (fire && !this.longPressed) {
        this.flash(this.undoBtn, 'undo');
        this.h.undo();
      }
      this.longPressed = false;
    };
    this.undoBtn.addEventListener('pointerup', () => release(true));
    this.undoBtn.addEventListener('pointerleave', () => release(false));
    this.undoBtn.addEventListener('pointercancel', () => release(false));
    this.undoBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.h.undo();
      }
    });
    // D-pad / keyboard: the toolbar is the bottom layer of the focus stack.
    // Opening and closing go through the palm, like a tap: main.ts's
    // setCollapsed owns the real state (the collapsed class that hides the
    // rail, the panels it closes, the tool it resets), not setOpen alone.
    registerNavLayer({
      el: this.stack,
      label: 'toolbar',
      isOpen: () => this.open,
      close: () => {
        if (this.open) this.palmBtn.click();
      },
      open: () => {
        if (!this.open) this.palmBtn.click();
      },
    });
  }

  button(name: IconName, label: string, cls = 'hud-btn'): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = cls;
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.title = label;
    b.innerHTML = icon(name);
    return b;
  }

  setIcon(b: HTMLButtonElement, name: IconName): void {
    b.innerHTML = icon(name);
  }

  /** Set a button's label (its tooltip too). */
  setLabel(b: HTMLButtonElement, label: string): void {
    b.setAttribute('aria-label', label);
    b.title = label;
  }

  private flash(b: HTMLButtonElement, name: IconName) {
    this.setIcon(b, name);
    b.classList.remove('flash');
    void b.offsetWidth;
    b.classList.add('flash');
    window.setTimeout(() => this.setIcon(b, 'undo'), 450);
  }

  /** One of the rail's three groups (0: inbox, hand, dirt · 1: bag, store · 2: view, manage). */
  group(i: 0 | 1 | 2): HTMLDivElement {
    return this.groups[i];
  }

  /** The dirt flyout's buttons. */
  setDirt(defs: DirtDef[], pick: (id: string) => void): void {
    this.flyout.innerHTML = '';
    for (const d of defs) {
      if (d.sep && this.flyout.childElementCount) {
        const hr = document.createElement('span');
        hr.className = 'hud-sep';
        this.flyout.appendChild(hr);
      }
      const b = this.button(d.icon, d.label, 'hud-btn hud-tool');
      b.setAttribute('role', 'radio');
      b.dataset.tool = d.id;
      b.addEventListener('click', () => pick(d.id));
      this.flyout.appendChild(b);
    }
  }

  /**
   * Highlight the current tool: `look` (the hand), `place` (the bag, an
   * item in hand) or one of the dirt tools by id (its flyout shows then).
   */
  setTool(id: string): void {
    const dirt = [...this.flyout.querySelectorAll<HTMLButtonElement>('[data-tool]')].some((b) => b.dataset.tool === id);
    for (const b of this.rail.querySelectorAll<HTMLButtonElement>('button[data-tool]')) {
      const on = b.dataset.tool === id;
      b.classList.toggle('active', on);
      if (b.getAttribute('role') === 'radio') b.setAttribute('aria-checked', String(on));
      else b.setAttribute('aria-pressed', String(on));
    }
    this.dirtBtn.classList.toggle('active', dirt);
    this.dirtBtn.setAttribute('aria-expanded', String(dirt));
    this.flyout.classList.toggle('open', dirt);
  }

  /** Open the rail (the palm becomes a ×) or close it back down to the palm. */
  setOpen(open: boolean): void {
    this.isOpen = open;
    this.root.classList.toggle('open', open);
    this.rail.inert = !open;
    this.undoBtn.inert = !open;
    this.setIcon(this.palmBtn, open ? 'close' : 'palmtree');
    this.setLabel(this.palmBtn, open ? 'Close the toolbar' : 'Open the toolbar');
    this.palmBtn.setAttribute('aria-expanded', String(open));
  }

  get open(): boolean {
    return this.isOpen;
  }

  private lastUndo = -1;
  private lastRedo = -1;

  setUndoState(undoCount: number, redoCount: number): void {
    if (undoCount === this.lastUndo && redoCount === this.lastRedo) return;
    this.lastUndo = undoCount;
    this.lastRedo = redoCount;
    this.undoBtn.classList.toggle('dim', undoCount === 0 && redoCount === 0);
    this.undoBtn.dataset.count = String(undoCount);
  }

  /** Tint the UI to match the current palette. */
  setColors(fg: string, bg: string): void {
    const r = document.documentElement.style;
    if (r.getPropertyValue('--ui-fg') === fg && r.getPropertyValue('--ui-bg') === bg) return;
    r.setProperty('--ui-fg', fg);
    r.setProperty('--ui-bg', bg);
  }
}
