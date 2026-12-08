// Browser entry of dsh-voice-to-text (bundled into client.js by scripts/build-client.mjs).
import React from 'react';
import { App } from './App.jsx';
import { ErrorBoundary, bindDirectoryPicker } from './components.jsx';
import { dictionaries, bindTranslate, t } from './i18n.js';
import css from './styles.css';
import { PACKAGE_NAME, PANEL_ID } from '../shared/constants.js';

export const inject = ['slots'];

const NS = PACKAGE_NAME;

/** Sidebar icon: inherits `currentColor`, sized by the shell. */
export function PanelIcon({ size = 16 }) {
  return (
    <svg data-dsh-panel-entry width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0" />
      <path d="M12 18v3" />
    </svg>
  );
}

/** @param {any} ctx */
/** The panel page, isolated by an error boundary so a render fault shows a readable card instead of a blank column. */
function Panel() { return <ErrorBoundary><App /></ErrorBoundary>; }

export function apply(ctx) {
  // Dictionaries attach only while the locale service exists; without it the built-in zh/en fallback is used.
  ctx.inject(['locale'], (scope) => {
    scope.effect(() => scope.locale.register(NS, dictionaries), 'dsh-voice-to-text: dictionaries');
    bindTranslate((key, params) => scope.locale.bind(NS)(key, params));
  });

  // The host directory picker is optional: without it path fields stay plain text inputs.
  ctx.inject(['uiWorkspace'], (scope) => {
    bindDirectoryPicker(() => scope.uiWorkspace.pickDirectory());
    scope.effect(() => () => bindDirectoryPicker(null), 'dsh-voice-to-text: directory picker');
  });

  ctx.effect(() => {
    const style = document.createElement('style');
    style.setAttribute('data-plugin-css', PACKAGE_NAME);
    style.textContent = css;
    document.head.appendChild(style);
    return () => style.remove();
  }, 'dsh-voice-to-text: styles');

  const slots = ctx.slots;
  if (!slots) return;

  ctx.effect(() => slots.inject('sidebar.panellist', () => slots.register(
    { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => t('entry.label') },
    PanelIcon,
  )), 'dsh-voice-to-text: sidebar entry');

  ctx.effect(() => slots.inject('main', () => slots.register(
    { name: 'main', key: PANEL_ID, children: {}, inject: () => ({}) },
    Panel,
  )), 'dsh-voice-to-text: main panel');
}
