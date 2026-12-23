import{n as e}from"./rolldown-runtime-Dl_DZoUm.js";import{i as t,t as n}from"./vendor-react-vSjwcCaW.js";var r=e(t(),1),i=n(),a=({className:e=`w-6 h-6`,color:t=`currentColor`,"aria-label":n})=>{let r=!!n?.trim();return i.jsxs(`svg`,{className:e,viewBox:`0 0 1000 1000`,fill:`none`,xmlns:`http://www.w3.org/2000/svg`,role:r?`img`:void 0,"aria-label":r?n:void 0,"aria-hidden":!r||void 0,focusable:`false`,children:[i.jsx(`path`,{d:`
          M 160 290
          C 160 245, 185 225, 225 225
          L 425 272
          C 455 278, 470 295, 470 325
          L 470 435
          C 440 448, 412 460, 385 470
          L 385 390
          C 385 370, 375 358, 355 352
          L 270 330
          C 250 325, 245 338, 245 358
          L 245 642
          C 245 662, 250 675, 270 670
          L 355 648
          C 375 642, 385 630, 385 610
          L 385 530
          C 412 520, 440 512, 470 510
          L 470 675
          C 470 705, 455 722, 425 728
          L 225 775
          C 185 775, 160 755, 160 710
          Z
        `,fill:t}),i.jsx(`path`,{d:`
          M 840 290
          C 840 245, 815 225, 775 225
          L 575 272
          C 545 278, 530 295, 530 325
          L 530 435
          C 560 448, 588 460, 615 470
          L 615 390
          C 615 370, 625 358, 645 352
          L 730 330
          C 750 325, 755 338, 755 358
          L 755 642
          C 755 662, 750 675, 730 670
          L 645 648
          C 625 642, 615 630, 615 610
          L 615 530
          C 588 520, 560 512, 530 510
          L 530 675
          C 530 705, 545 722, 575 728
          L 775 775
          C 815 775, 840 755, 840 710
          Z
        `,fill:t})]})};function o(){let[e,t]=r.useState(()=>{try{let e=new URLSearchParams(window.location.search).get(`theme`);if(e===`dark`||e===`light`)return e;let t=localStorage.getItem(`airbridge_theme`);return t===`dark`||t===`light`?t:(window.matchMedia(`(prefers-color-scheme: dark)`).matches,`dark`)}catch{return`dark`}}),n=r.useCallback(e=>{let t=document.documentElement;e===`dark`?(t.classList.add(`dark`),t.classList.remove(`light`)):(t.classList.remove(`dark`),t.classList.add(`light`));let n=document.querySelector(`meta[name="theme-color"]`);n&&n.setAttribute(`content`,e===`dark`?`#0A0B0E`:`#F2F4F7`);try{localStorage.setItem(`airbridge_theme`,e)}catch{}},[]);r.useEffect(()=>{n(e)},[e,n]);let i=r.useCallback(()=>{t(e=>e===`dark`?`light`:`dark`)},[]),a=r.useCallback(e=>{t(e)},[]);return{theme:e,isDark:e===`dark`,toggleTheme:i,setTheme:a}}export{a as n,o as t};