import { createElement, type ComponentProps } from 'react';
import { LandingView } from './views/LandingView';
import { LoginPage } from './views/LoginPage';
import { SignupView } from './views/SignupView';
import { VerifyEmailView } from './views/VerifyEmailView';
import { ForgotPasswordView } from './views/ForgotPasswordView';
import { ResetPasswordView } from './views/ResetPasswordView';
import { GoogleCallbackView } from './views/GoogleCallbackView';
import { GuidePage } from './pages/Guide/GuidePage';
import { PrivacyPage } from './pages/Privacy/PrivacyPage';

export interface GoogleCallbackInput { code?: string; state?: string; error?: string }
export interface MyCalendarCallbackInput { code?: string; state?: string; error?: string; mode?: 'select'; returnTo?: string }
export interface MySheetsCallbackInput { code?: string; state?: string; error?: string; mode?: 'select'; returnTo?: string }
export interface TrelloCallbackInput { code?: string; state?: string; error?: string }
export interface GitHubCallbackInput { code?: string; state?: string; error?: string }
export interface NotionCallbackInput { code?: string; state?: string; error?: string }
export interface JiraCallbackInput { code?: string; state?: string; error?: string }
export interface TelegramCallbackInput { state?: string; botUsername?: string; deepLinkUrl?: string; groupDeepLinkUrl?: string; error?: string }
export interface PluginOAuthCallbackInput {
  callbackKind: 'shared' | 'native_dedicated' | 'external_dedicated';
  callbackPath: string;
  pluginId?: string;
  connectorId?: string;
  issuerKey?: string;
  codeValues: string[];
  stateValues: string[];
  issValues: string[];
  error?: string;
  errorDescription?: string;
}
type PublicViewProps = ComponentProps<typeof LoginPage> & { navigate: (path: string, replace?: boolean) => void; token?: string; googleCallback?: GoogleCallbackInput };

// Path routes preserve direct conversation links and native browser history without a router dependency.
export const routes = [
  { kind: 'home', pattern: /^\/$/, publicView: (props: PublicViewProps) => createElement(LandingView, props) },
  { kind: 'login', pattern: /^\/login\/?$/, publicView: (props: PublicViewProps) => createElement(LoginPage, props) },
  { kind: 'signup', pattern: /^\/signup\/?$/, publicView: (props: PublicViewProps) => createElement(SignupView, props) },
  { kind: 'verify-email', pattern: /^\/verify-email\/?$/, publicView: (props: PublicViewProps) => createElement(VerifyEmailView, props) },
  { kind: 'resend-verification', pattern: /^\/resend-verification\/?$/, publicView: (props: PublicViewProps) => createElement(VerifyEmailView, { ...props, resend: true }) },
  { kind: 'forgot-password', pattern: /^\/forgot-password\/?$/, publicView: (props: PublicViewProps) => createElement(ForgotPasswordView, props) },
  { kind: 'reset-password', pattern: /^\/reset-password\/?$/, publicView: (props: PublicViewProps) => createElement(ResetPasswordView, props) },
  { kind: 'google-callback', pattern: /^\/auth\/google\/callback\/?$/, publicView: (props: PublicViewProps) => createElement(GoogleCallbackView, props) },
  { kind: 'gmail-callback', pattern: /^\/connections\/gmail\/callback\/?$/ },
  { kind: 'slack-callback', pattern: /^\/connections\/myslack\/callback\/?$/ },
  { kind: 'mycalendar-callback', pattern: /^\/connections\/mycalendar\/callback\/?$/ },
  { kind: 'mysheets-callback', pattern: /^\/connections\/mysheets\/callback\/?$/ },
  { kind: 'trello-callback', pattern: /^\/connections\/trello\/callback\/?$/ },
  { kind: 'github-callback', pattern: /^\/connections\/github\/callback\/?$/ },
  { kind: 'notion-callback', pattern: /^\/connections\/(?:my)?notion\/callback\/?$/ },
  { kind: 'jira-callback', pattern: /^\/connections\/(?:my)?jira\/callback\/?$/ },
  { kind: 'telegram-callback', pattern: /^\/connections\/telegram\/callback\/?$/ },
  { kind: 'plugin-oauth-callback', callbackKind: 'shared', pattern: /^\/connections\/callback\/?$/ },
  { kind: 'plugin-oauth-callback', callbackKind: 'native_dedicated', pattern: /^\/connections\/native\/([a-z][a-z0-9_-]{0,63})\/([0-9a-f]{16})\/callback\/?$/i },
  { kind: 'plugin-oauth-callback', callbackKind: 'external_dedicated', pattern: /^\/connections\/external\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{16})\/callback\/?$/i },
  { kind: 'conversation', pattern: /^\/c\/([^/]+)\/?$/ },
  { kind: 'admin-users', pattern: /^\/admin\/users\/?$/ },
  { kind: 'account', pattern: /^\/account\/?$/ },
  { kind: 'settings', pattern: /^\/settings\/?$/ },
  { kind: 'history', pattern: /^\/history\/?$/ },
  { kind: 'inbox', pattern: /^\/inbox\/?$/ },
  { kind: 'guide', pattern: /^\/guide\/?$/, publicView: (props: PublicViewProps) => createElement(GuidePage, { navigate: props.navigate }) },
  { kind: 'privacy', pattern: /^\/privacy\/?$/, publicView: (props: PublicViewProps) => createElement(PrivacyPage, { navigate: props.navigate }) },
] as const;
export type AppRoute = { kind: Exclude<typeof routes[number]['kind'], 'conversation'> | 'not-found'; token?: string; googleCallback?: GoogleCallbackInput; mycalendarCallback?: MyCalendarCallbackInput; mysheetsCallback?: MySheetsCallbackInput; trelloCallback?: TrelloCallbackInput; githubCallback?: GitHubCallbackInput; notionCallback?: NotionCallbackInput; jiraCallback?: JiraCallbackInput; telegramCallback?: TelegramCallbackInput; pluginOAuthCallback?: PluginOAuthCallbackInput } | { kind: 'conversation'; conversationId: string };

export function readRoute(): AppRoute {
  const query = new URLSearchParams(window.location.search);
  const view = query.get('view');
  if (window.location.pathname === '/' && (view === 'verify-email' || view === 'reset-password')) {
    return { kind: view, token: query.get('token') ?? undefined };
  }
  for (const route of routes) {
    const match = window.location.pathname.match(route.pattern);
    if (!match) continue;
    if (route.kind === 'google-callback' || route.kind === 'gmail-callback' || route.kind === 'slack-callback') {
      const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
      return { kind: route.kind, googleCallback: { code: single('code'), state: single('state'), error: query.has('error') ? 'denied' : undefined } };
    }
    if (route.kind === 'mycalendar-callback') {
      const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
      const mode = single('mode') === 'select' ? ('select' as const) : undefined;
      return {
        kind: route.kind,
        mycalendarCallback: {
          code: single('code'),
          state: single('state'),
          error: query.has('error') ? 'denied' : undefined,
          mode,
          returnTo: single('returnTo'),
        },
      };
    }
    if (route.kind === 'mysheets-callback') {
      const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
      const mode = single('mode') === 'select' ? ('select' as const) : undefined;
      return {
        kind: route.kind,
        mysheetsCallback: {
          code: single('code'),
          state: single('state'),
          error: query.has('error') ? 'denied' : undefined,
          mode,
          returnTo: single('returnTo'),
        },
      };
    }
    if (route.kind === 'trello-callback') {
      const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
      return {
        kind: route.kind,
        trelloCallback: {
          code: single('code'),
          state: single('state'),
          error: query.has('error') ? 'denied' : undefined,
        },
      };
    }
    if (route.kind === 'github-callback' || route.kind === 'jira-callback') {
      const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
      return {
        kind: route.kind,
        [route.kind === 'jira-callback' ? 'jiraCallback' : 'githubCallback']: {
          code: single('code'),
          state: single('state'),
          error: query.has('error') ? 'denied' : undefined,
        },
      };
    }
    if (route.kind === 'notion-callback') {
      const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
      return {
        kind: route.kind,
        notionCallback: {
          code: single('code'),
          state: single('state'),
          error: query.has('error') ? 'denied' : undefined,
        },
      };
    }
    if (route.kind === 'telegram-callback') {
      const single = (key: string) => query.getAll(key).length === 1 ? query.get(key) || undefined : undefined;
      return {
        kind: route.kind,
        telegramCallback: {
          state: single('state'),
          botUsername: single('botUsername'),
          deepLinkUrl: single('deepLinkUrl'),
          groupDeepLinkUrl: single('groupDeepLinkUrl'),
          error: query.has('error') ? 'denied' : undefined,
        },
      };
    }
    if (route.kind === 'plugin-oauth-callback') {
      const rawError = query.get('error');
      const rawErrorDesc = query.get('error_description');
      const error = rawError && rawError.trim() ? rawError.trim().slice(0, 64) : undefined;
      const errorDescription =
        rawErrorDesc && rawErrorDesc.trim() ? rawErrorDesc.trim().slice(0, 200) : undefined;
      return {
        kind: route.kind,
        pluginOAuthCallback: {
          callbackKind: route.callbackKind,
          callbackPath: window.location.pathname,
          ...(route.callbackKind === 'native_dedicated'
            ? { pluginId: match[1]!.toLowerCase(), issuerKey: match[2]!.toLowerCase() }
            : {}),
          ...(route.callbackKind === 'external_dedicated'
            ? { connectorId: match[1]!.toLowerCase(), issuerKey: match[2]!.toLowerCase() }
            : {}),
          codeValues: query.getAll('code'),
          stateValues: query.getAll('state'),
          issValues: query.getAll('iss'),
          ...(error ? { error } : {}),
          ...(errorDescription ? { errorDescription } : {}),
        },
      };
    }
    if (route.kind === 'conversation') {
      try { return { kind: route.kind, conversationId: decodeURIComponent(match[1]) }; }
      catch { return { kind: 'not-found' }; }
    }
    return { kind: route.kind, ...(route.kind === 'verify-email' || route.kind === 'reset-password' ? { token: query.get('token') ?? undefined } : {}) };
  }
  return { kind: 'not-found' };
}

export const conversationPath = (id: string) => `/c/${encodeURIComponent(id)}`;
