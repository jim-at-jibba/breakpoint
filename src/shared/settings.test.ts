import { describe, expect, it } from 'vitest'
import { DEFAULT_CONSOLE_SETTINGS } from './console-floor'
import { DEFAULT_PANEL, type PanelState } from './panel'
import {
  DEFAULT_SETTINGS,
  readSettingsFile,
  SETTINGS_FILE_VERSION,
  writeSettingsFile
} from './settings'

describe('reading the settings file', () => {
  it('round-trips what was written', () => {
    const panel: PanelState = { side: 'right', visible: false, sizes: { bottom: 200, right: 512 } }
    const written = writeSettingsFile({
      theme: 'light',
      panel,
      console: DEFAULT_CONSOLE_SETTINGS,
      scrollSync: false
    })

    expect(written).toEqual({
      version: SETTINGS_FILE_VERSION,
      theme: 'light',
      panel,
      console: DEFAULT_CONSOLE_SETTINGS,
      scrollSync: false
    })
    expect(readSettingsFile(written)).toEqual({
      ok: true,
      settings: { theme: 'light', panel, console: DEFAULT_CONSOLE_SETTINGS, scrollSync: false }
    })
  })

  it('defaults a setting the file does not mention', () => {
    expect(readSettingsFile({ version: SETTINGS_FILE_VERSION })).toEqual({
      ok: true,
      settings: DEFAULT_SETTINGS
    })
  })

  it('keeps the settings it knows and ignores the ones it does not', () => {
    const read = readSettingsFile({
      version: SETTINGS_FILE_VERSION,
      theme: 'dark',
      density: 'roomy'
    })

    expect(read).toEqual({
      ok: true,
      settings: {
        theme: 'dark',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: true
      }
    })
  })

  it('refuses a file written by a newer Breakpoint rather than reading past it', () => {
    const read = readSettingsFile({ version: SETTINGS_FILE_VERSION + 1, theme: 'light' })

    expect(read).toMatchObject({ ok: false, reason: 'newer' })
  })

  it.each([
    ['not an object', []],
    ['no version', { theme: 'light' }],
    ['a version that is not a whole number', { version: 1.5, theme: 'light' }],
    ['a theme that is not one of the three', { version: SETTINGS_FILE_VERSION, theme: 'auto' }],
    ['a theme that is not a string', { version: SETTINGS_FILE_VERSION, theme: 1 }],
    ['a panel that is not an object', { version: SETTINGS_FILE_VERSION, panel: 'bottom' }],
    [
      'a panel docked to a side it has not got',
      { version: SETTINGS_FILE_VERSION, panel: { side: 'left' } }
    ],
    [
      'a panel size that is not a number',
      { version: SETTINGS_FILE_VERSION, panel: { sizes: { bottom: '278px' } } }
    ]
  ])('refuses a file with %s', (_what, raw) => {
    expect(readSettingsFile(raw)).toMatchObject({ ok: false, reason: 'corrupt' })
  })
})

describe('the panel in the settings file', () => {
  it('reads a file from before the panel was a setting as the default arrangement', () => {
    expect(readSettingsFile({ version: SETTINGS_FILE_VERSION, theme: 'dark' })).toEqual({
      ok: true,
      settings: {
        theme: 'dark',
        panel: DEFAULT_PANEL,
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: true
      }
    })
  })

  it('defaults each part of the panel the file does not mention', () => {
    expect(
      readSettingsFile({ version: SETTINGS_FILE_VERSION, panel: { sizes: { right: 600 } } })
    ).toEqual({
      ok: true,
      settings: {
        theme: DEFAULT_SETTINGS.theme,
        panel: { ...DEFAULT_PANEL, sizes: { ...DEFAULT_PANEL.sizes, right: 600 } },
        console: DEFAULT_CONSOLE_SETTINGS,
        scrollSync: true
      }
    })
  })
})

describe('the console in the settings file', () => {
  it('keeps preserve-log through a write and a read', () => {
    const settings = { ...DEFAULT_SETTINGS, console: { preserveLog: false } }
    expect(readSettingsFile(writeSettingsFile(settings))).toEqual({ ok: true, settings })
  })

  it('preserves the log when the file is from before the console', () => {
    expect(readSettingsFile({ version: SETTINGS_FILE_VERSION, theme: 'dark' })).toMatchObject({
      ok: true,
      settings: { console: { preserveLog: true } }
    })
  })

  it('refuses a preserve-log that is not true or false', () => {
    expect(
      readSettingsFile({ version: SETTINGS_FILE_VERSION, console: { preserveLog: 'yes' } })
    ).toEqual({
      ok: false,
      reason: 'corrupt',
      message: 'console.preserveLog must be true or false'
    })
  })
})

describe('scroll sync in the settings file', () => {
  it('is on when the file is from before scroll sync', () => {
    expect(readSettingsFile({ version: SETTINGS_FILE_VERSION, theme: 'dark' })).toMatchObject({
      ok: true,
      settings: { scrollSync: true }
    })
  })

  it('keeps it off through a write and a read', () => {
    const settings = { ...DEFAULT_SETTINGS, scrollSync: false }
    expect(readSettingsFile(writeSettingsFile(settings))).toEqual({ ok: true, settings })
  })

  it('refuses a scroll sync that is not true or false', () => {
    expect(readSettingsFile({ version: SETTINGS_FILE_VERSION, scrollSync: 'on' })).toEqual({
      ok: false,
      reason: 'corrupt',
      message: 'scrollSync must be true or false'
    })
  })
})
