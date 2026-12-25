<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { DemoName } from '../demo/demos';

const props = defineProps<{ name: DemoName }>();

const host = ref<HTMLElement>();
const state = ref<'loading' | 'ready' | 'failed'>('loading');
let observer: IntersectionObserver | undefined;
let unmount: (() => void) | undefined;
let isGone = false;

async function load() {
  try {
    const { mountDemo } = await import('../demo/demos');
    if (isGone || !host.value) return;
    unmount = mountDemo(host.value, props.name);
    state.value = 'ready';
  } catch {
    state.value = 'failed';
  }
}

// React loads only when a reader comes near a demo.
onMounted(() => {
  observer = new IntersectionObserver(
    entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer?.disconnect();
      void load();
    },
    { rootMargin: '300px' },
  );
  if (host.value) observer.observe(host.value);
});

onBeforeUnmount(() => {
  isGone = true;
  observer?.disconnect();
  unmount?.();
});
</script>

<template>
  <div class="accounts-demo" :data-demo="name">
    <p v-if="state !== 'ready'">
      {{
        state === 'failed' ? 'The demo could not be loaded.' : 'Loading demo…'
      }}
    </p>
    <div ref="host" />
  </div>
</template>

<style scoped>
.accounts-demo {
  margin: 16px 0;
  padding: 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
}

.accounts-demo p {
  margin: 0;
  color: var(--vp-c-text-2);
  font-size: 14px;
}

/* Reserve the height, so the page does not jump when a demo loads. */
.accounts-demo[data-demo='panel'] {
  min-height: 640px;
}

.accounts-demo[data-demo='tile'] {
  min-height: 254px;
}

@media (max-width: 640px) {
  .accounts-demo {
    padding: 16px;
  }

  .accounts-demo[data-demo='panel'] {
    min-height: 960px;
  }
}
</style>
