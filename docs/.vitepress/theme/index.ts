import { h } from 'vue';
import type { EnhanceAppContext } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import RuncellMark from './RuncellMark.vue';
import AccountsDemo from './AccountsDemo.vue';
import CopyMarkdown from './CopyMarkdown.vue';
import './custom.css';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }: EnhanceAppContext) {
    app.component('AccountsDemo', AccountsDemo);
  },
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      'home-hero-image': () => h(RuncellMark),
      'doc-before': () => h(CopyMarkdown),
    }),
};
