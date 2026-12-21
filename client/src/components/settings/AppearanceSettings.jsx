import React, { useState } from 'react';
import { Segmented } from '../DownloadOptionsFields.jsx';
import { SettingRow } from './DownloadsSettings.jsx';
import { getTheme, setTheme } from '../../theme.js';
import { getEffectiveDensity, setDensity } from '../../density.js';

// Color mode and density.
export default function AppearanceSettings() {
  const [theme, setThemeState] = useState(getTheme);
  const [density, setDensityState] = useState(getEffectiveDensity);

  return (
    <div className="setting-rows">
      <SettingRow label="Theme" description="Material 3 Expressive dark or light palette">
        <Segmented
          size="sm"
          value={theme}
          onChange={(v) => { setTheme(v); setThemeState(v); }}
          options={[
            { value: 'dark', label: 'Dark' },
            { value: 'light', label: 'Light' },
            { value: 'system', label: 'System' },
          ]}
        />
      </SettingRow>
      <SettingRow label="Density" description="Compact fits more rows on screen">
        <Segmented
          size="sm"
          value={density === 'compact' ? 'compact' : 'comfortable'}
          onChange={(v) => { setDensity(v); setDensityState(v); }}
          options={[{ value: 'comfortable', label: 'Cozy' }, { value: 'compact', label: 'Compact' }]}
        />
      </SettingRow>
    </div>
  );
}
