import React, { useState, useEffect } from 'react';
import { Eye, EyeOff, CheckCircle, AlertCircle, Trash2, RefreshCw, Plug, Save, Pencil, SlidersHorizontal } from 'lucide-react';
import { useTheme } from '../../hooks/useTheme.js';
import PanelIconButton from '../shared/PanelIconButton.jsx';
import {
  SettingsPage, SettingsSection, SettingsRow, SettingsNote, SettingsBlock,
  SettingsButton, SettingsButtons, OptionGroup
} from './SettingsLayout.jsx';
import apiKeyManager from '../../services/apiKeyManager.js';
import { useProviderModels } from '../../hooks/useProviderModels.js';
import { getProviderLabel } from '../../services/modelCatalog.js';
import debugConfig from '../../utils/debugConfig.js';
import { askConfirm } from '../shared/appDialogs.js';
import { useWizardMode } from '../../hooks/useWizardMode.js';
import { WIZARD_MODE_OPTIONS } from '../../wizard/wizardMode.js';
import { appleModelHealth, unavailableReason, APPLE_LABEL, APPLE_MODEL_ID } from '../../services/appleModel.js';
import './AISection.css';
// Installs the one-time "who receives what" consent in front of every AI request.
import '../../ai/aiConsentPrompt.js';

/**
 * Read a stored wizard iteration cap, preserving an explicit 0 (= ∞ on the
 * slider). Absent/empty/NaN → default. Number(null) is 0, so the raw string is
 * guarded before coercion.
 */
function readStoredIterations(key, def) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
  } catch {
    return def;
  }
}

/**
 * Where the key ends up. It belongs to the field that takes the key, so it sits
 * inside that row above its dividing line rather than floating under the whole
 * form — both key inputs carry it, cloud and local.
 */
const KEY_STORAGE_NOTE = 'API key stored locally in browser localStorage (obfuscated but not encrypted)';

// Where an Ask The Wizard prompt lands. This used to be two settings of three
// options each — one per element kind, each with an "Ask each time" that opened a
// confirm dialog. The dialog now always opens, because it is how you choose WHAT
// to ask, so "ask each time" no longer names anything; and there was never a
// reason for Connections and Things to remember different destinations. The
// control also lives in the dialog itself, where it is stickier than it is here.
const WIZARD_DESTINATION_OPTIONS = [
  { label: 'New conversation', value: 'new' },
  { label: 'Add to current', value: 'current' }
];

/**
 * AI Settings Section, built from the shared Settings layout pieces
 * (SettingsLayout.jsx), with selects and inline controls
 */
const AISection = () => {
  const theme = useTheme();
  const [apiKey, setApiKey] = useState('');
  const [provider, setProvider] = useState('openrouter');
  // Apple's on-device model, offered where this device has it (services/appleModel.js).
  const [apple, setApple] = useState(null);
  // Runs on this machine or device: no key, no hosted model list.
  const onDevice = provider === 'local' || provider === 'apple';
  const [customProviderName, setCustomProviderName] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [model, setModel] = useState('');
  // Sticky "Custom..." selection: the derived check below can't tell "user picked
  // Custom and hasn't typed yet" from "model is empty", so track it explicitly.
  const [useCustomModel, setUseCustomModel] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [existingKeyInfo, setExistingKeyInfo] = useState(null);
  const [isValidating, setIsValidating] = useState(false);
  const [recentModels, setRecentModels] = useState([]);
  // Providers the user already has a saved key for. The panel edits one active
  // config, so without this a stored key for another provider is invisible.
  const [savedProviders, setSavedProviders] = useState([]);
  const [isEditingExisting, setIsEditingExisting] = useState(false);
  const [allowKeyEdit, setAllowKeyEdit] = useState(true);
  const [localPresets] = useState(() => apiKeyManager.getLocalProviderPresets());
  const [selectedPreset, setSelectedPreset] = useState(null);
  // Preserve an explicit stored 0 (= ∞ on the slider) instead of coercing it back
  // to the default via ||. Absent/empty/NaN → default. (Number(null) is 0, so the
  // raw string is guarded before coercion.)
  const [maxIterationsLocal, setMaxIterationsLocal] = useState(() => readStoredIterations('rs.wizard.maxIterationsLocal', 177));
  const [maxIterationsCloud, setMaxIterationsCloud] = useState(() => readStoredIterations('rs.wizard.maxIterationsCloud', 77));
  const [connectionTestResult, setConnectionTestResult] = useState(null);
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [wizardMode, setWizardMode] = useWizardMode();
  const [wizardDestination, setWizardDestinationLocal] = useState(() => {
    try { return debugConfig.getWizardDestination(); } catch { return 'new'; }
  });

  // The picker writes this too, so listen rather than assume this panel is the
  // only thing that can change it.
  useEffect(() => {
    const handler = (newConfig) => {
      const next = newConfig?.wizardDestination;
      if (next && next !== wizardDestination) setWizardDestinationLocal(next);
    };
    return debugConfig.addListener(handler);
  }, [wizardDestination]);

  const handleWizardDestinationChange = (value) => {
    setWizardDestinationLocal(value);
    try { debugConfig.setWizardDestination(value); } catch (err) {
      console.error('Failed to persist wizard destination:', err);
    }
  };

  const providers = apiKeyManager.getCommonProviders();
  // Live model list from the provider's own models endpoint, with a static
  // fallback — hand-maintained lists go stale within weeks.
  const { models: providerModels, isLive, isLoading: isLoadingModels, needsKey: modelsNeedKey, refresh: refreshModels } =
    useProviderModels(provider, apiKey, endpoint, model);
  // Custom either because the user picked "Custom...", or because the stored model
  // isn't one of the provider's presets (e.g. restored from a saved key).
  const isCustomModel = useCustomModel || (!!model && !providerModels.some(m => m.id === model));

  // Load existing key and recent models on mount
  useEffect(() => {
    loadExistingKey();
    loadRecentModels();
    loadSavedProviders();
  }, []);

  const loadExistingKey = async () => {
    try {
      const keyInfo = await apiKeyManager.getAPIKeyInfo();
      if (keyInfo) {
        setExistingKeyInfo(keyInfo);
        setProvider(keyInfo.provider);
        setEndpoint(keyInfo.endpoint || '');
        setModel(keyInfo.model || '');
        setUseCustomModel(false);
        setIsEditingExisting(false);
        setAllowKeyEdit(false);
      } else {
        setAllowKeyEdit(true);
        setEndpoint(apiKeyManager.getDefaultEndpoint(provider));
        setModel(apiKeyManager.getDefaultModel(provider));
      }
    } catch (error) {
      console.error('Failed to load existing key info:', error);
    }
  };

  const loadSavedProviders = async () => {
    try {
      const profiles = await apiKeyManager.listProfiles();
      setSavedProviders([...new Set((profiles || []).map(p => p.provider).filter(Boolean))]);
    } catch (err) {
      console.warn('Failed to list saved API key profiles:', err);
    }
  };

  const loadRecentModels = async () => {
    try {
      if (typeof apiKeyManager.getRecentOpenRouterModels === 'function') {
        const models = await apiKeyManager.getRecentOpenRouterModels();
        setRecentModels(models);
      }
    } catch (err) {
      console.warn('Failed to load recent OpenRouter models:', err);
    }
  };

  useEffect(() => {
    let live = true;
    appleModelHealth().then(h => { if (live) setApple(h); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const handleProviderChange = (newProvider) => {
    setProvider(newProvider);
    setSelectedPreset(null);
    setConnectionTestResult(null);
    setUseCustomModel(false);
    if (newProvider === 'apple') {
      setEndpoint('');
      setModel(APPLE_MODEL_ID);
    } else if (newProvider !== 'custom') {
      const defaultEndpoint = apiKeyManager.getDefaultEndpoint(newProvider);
      const defaultModel = apiKeyManager.getDefaultModel(newProvider);
      setEndpoint(defaultEndpoint);
      setModel(defaultModel);
    } else {
      setEndpoint('');
      setModel('');
    }
  };

  const handlePresetSelect = (preset) => {
    setSelectedPreset(preset);
    setUseCustomModel(false);
    setProvider('local');
    setEndpoint(preset.endpoint);
    setModel(preset.commonModels[0] || '');
    if (!preset.requiresApiKey) {
      setApiKey('local');
    }
    setConnectionTestResult(null);
  };

  const testLocalConnection = async () => {
    if (!endpoint) {
      setConnectionTestResult({ success: false, message: 'Please enter an endpoint URL first' });
      return;
    }

    setIsTestingConnection(true);
    setConnectionTestResult(null);
    setError('');
    setSuccess('');

    try {
      const modelsEndpoint = endpoint.replace('/v1/chat/completions', '/v1/models');
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(modelsEndpoint, {
        method: 'GET',
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (response.ok) {
        const data = await response.json();
        const models = data.data?.map(m => m.id) || [];
        setConnectionTestResult({
          success: true,
          message: `Connection successful! Found ${models.length} model(s)${models.length > 0 ? ': ' + models.slice(0, 3).join(', ') + (models.length > 3 ? '...' : '') : ''}`,
          models
        });
        setSuccess('Local LLM server connection verified!');
      } else {
        setConnectionTestResult({
          success: false,
          message: `Server responded with status ${response.status}`
        });
        setError(`Connection test failed: Server returned ${response.status}`);
      }
    } catch (error) {
      if (error.name === 'AbortError') {
        setConnectionTestResult({
          success: false,
          message: 'Connection timeout - is the server running?'
        });
        setError('Connection timeout. Make sure your local LLM server is running.');
      } else {
        setConnectionTestResult({
          success: false,
          message: `Cannot connect: ${error.message}`
        });
        setError(`Connection failed: ${error.message}`);
      }
    } finally {
      setIsTestingConnection(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setIsLoading(true);
    setError('');
    setSuccess('');

    try {
      let keyToStore = apiKey.trim();
      if (!keyToStore && !onDevice) {
        if (isEditingExisting && !allowKeyEdit) {
          keyToStore = await apiKeyManager.getAPIKey();
          if (!keyToStore) {
            throw new Error('Stored API key not found. Please enter it manually.');
          }
        } else {
          throw new Error('API key cannot be empty');
        }
      } else if (keyToStore && !apiKeyManager.validateAPIKey(keyToStore)) {
        throw new Error('Invalid API key');
      }

      if (onDevice && !keyToStore) {
        keyToStore = provider;
      }

      const finalProvider = provider === 'custom' ? customProviderName : provider;

      await apiKeyManager.storeAPIKey(keyToStore, finalProvider, {
        endpoint: provider === 'apple' ? '' : endpoint.trim(),
        model: provider === 'apple' ? APPLE_MODEL_ID : model.trim(),
        settings: {
          temperature: 0.7,
          max_tokens: 8192,
        }
      });

      setSuccess(`API key stored successfully for ${finalProvider}`);
      setApiKey('');
      setShowKey(false);
      setAllowKeyEdit(false);
      setIsEditingExisting(false);

      await loadExistingKey();
      await loadRecentModels();
      await loadSavedProviders();

      // Dispatch event to notify LeftAIView
      window.dispatchEvent(new Event('aiKeyConfigChanged'));

      // Clear success message after 3 seconds
      setTimeout(() => setSuccess(''), 3000);
    } catch (error) {
      setError(error.message);
    } finally {
      setIsLoading(false);
    }
  };

  const handleRemoveKey = async () => {
    if (!(await askConfirm({
      title: 'Remove API Key?',
      message: 'It is deleted from this device. You can add it again later.',
      confirmLabel: 'Remove',
      variant: 'danger',
    }))) {
      return;
    }

    setIsLoading(true);
    setError('');
    setSuccess('');

    try {
      await apiKeyManager.removeAPIKey();
      setExistingKeyInfo(null);
      setIsEditingExisting(false);
      setAllowKeyEdit(true);
      setSuccess('API key removed successfully');

      // Dispatch event to notify LeftAIView
      window.dispatchEvent(new Event('aiKeyConfigChanged'));

      setTimeout(() => setSuccess(''), 3000);
    } catch (error) {
      setError(error.message);
    } finally {
      setIsLoading(false);
    }
  };

  const handleTestKey = async () => {
    setIsValidating(true);
    setError('');
    setSuccess('');

    try {
      const storedKey = await apiKeyManager.getAPIKey();
      if (!storedKey) {
        throw new Error('No API key found');
      }

      // Calls the provider directly. This used to go through the bridge's
      // /api/ai/chat, which meant "test key" failed whenever no server was
      // running — reporting a bad key when the key was fine.
      const { callLLM } = await import('../../wizard/LLMClient.js');
      await callLLM(
        [{ role: 'user', content: 'test' }],
        [],
        {
          apiKey: storedKey,
          provider: existingKeyInfo?.provider || 'openrouter',
          endpoint: existingKeyInfo?.endpoint || '',
          model: existingKeyInfo?.model || '',
          maxTokens: 16
        }
      );

      setSuccess('API key works! Connection verified.');

      // Best-effort mirror into the bridge chat log; absent on web/iOS.
      const { bridgeFetch } = await import('../../services/bridgeConfig.js');
      await bridgeFetch('/api/bridge/chat/append', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'system',
          text: 'API Key Test: Connection successful! Your API key is working correctly.',
          channel: 'agent'
        })
      }).catch(e => console.warn('Failed to send test result to chat:', e));
    } catch (error) {
      setError(`API key test failed: ${error.message}`);

      try {
        const { bridgeFetch } = await import('../../services/bridgeConfig.js');
        await bridgeFetch('/api/bridge/chat/append', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            role: 'system',
            text: `API Key Test Failed: ${error.message}`,
            channel: 'agent'
          })
        }).catch(e => console.warn('Failed to send error to chat:', e));
      } catch { }
    } finally {
      setIsValidating(false);
    }
  };

  const formatTimestamp = (timestamp) => {
    return new Date(timestamp).toLocaleString();
  };

  const handleRecentModelSelect = (value) => {
    if (!value) return;
    setUseCustomModel(false);
    setModel(value);
  };

  const beginEditConfiguration = () => {
    setIsEditingExisting(true);
    setAllowKeyEdit(false);
    setApiKey('');
    setShowKey(false);
    setExistingKeyInfo(null);
  };

  // A test or save result, under the row whose button produced it. A plain
  // function rather than a component declared in here: a component type made
  // inside the render is a new type every render (see SettingsLayout.jsx).
  const result = (ok, children) => {
    const tone = ok ? theme.alert.success : theme.alert.error;
    const Icon = ok ? CheckCircle : AlertCircle;
    return (
      <div
        role={ok ? 'status' : 'alert'}
        style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '10px', backgroundColor: tone.bg, color: tone.text, border: `1px solid ${tone.border}`, borderRadius: '6px', fontSize: '0.8rem', overflow: 'hidden' }}
      >
        <Icon size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
        <span style={{ wordBreak: 'break-word', overflowWrap: 'anywhere', minWidth: 0 }}>{children}</span>
      </div>
    );
  };

  const results = (error || success) ? (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      {error && result(false, error)}
      {success && result(true, success)}
    </div>
  ) : null;

  const keyEyeButton = (extra = {}) => (
    <PanelIconButton
      icon={showKey ? EyeOff : Eye}
      size={16}
      onClick={() => setShowKey(!showKey)}
      title={showKey ? 'Hide key' : 'Show key'}
      style={{ position: 'absolute', right: '6px' }}
      {...extra}
    />
  );

  // The form, up to where a local server's own section breaks in.
  const formHead = (
    <>
      <SettingsRow
        title="Provider"
        description={savedProviders.length > 1
          ? 'AI service to use. Switching keeps each saved key.'
          : 'AI service to use'}
        control={(
          <select
            value={provider}
            onChange={(e) => handleProviderChange(e.target.value)}
            disabled={isLoading}
            className="modal-input"
          >
            {providers.map(p => (
              <option key={p.id} value={p.id}>
                {savedProviders.includes(p.id) ? `${p.name} (key saved)` : p.name}
              </option>
            ))}
            <option value="local">Local LLM Server</option>
            {(apple?.available || provider === 'apple') && <option value="apple">{APPLE_LABEL}</option>}
          </select>
        )}
      />

      {provider === 'custom' && (
        <SettingsRow
          title="Provider Name"
          description="Custom name"
          control={(
            <input
              type="text"
              value={customProviderName}
              onChange={(e) => setCustomProviderName(e.target.value)}
              placeholder="My Custom AI"
              disabled={isLoading}
              className="modal-input"
            />
          )}
        />
      )}

      {/* Apple's on-device model */}
      {provider === 'apple' && (
        <SettingsNote>
          {"Runs on this device with Apple's own model: nothing leaves it, and there is no key. "
            + "It can chat with you about your universe, but it can't build or edit: its window is "
            + "too small for the Wizard's tools. The Druid can use it too, in its own settings."}
          {apple && !apple.available && <div style={{ marginTop: 6 }}>{unavailableReason(apple)}</div>}
        </SettingsNote>
      )}

      {/* Model Selection (non-local providers) */}
      {!onDevice && (
        <SettingsRow
          title="Model"
          description={isLoadingModels
            ? `Loading ${getProviderLabel(provider)}'s current models…`
            : isLive
              ? `Live from ${getProviderLabel(provider)}, newest first`
              : modelsNeedKey
                ? savedProviders.includes(provider)
                  ? `Your saved ${getProviderLabel(provider)} key is stored. Re-enter it above to load current models.`
                  : `Add your ${getProviderLabel(provider)} key above to load current models`
                : `Couldn't reach ${getProviderLabel(provider)}. Showing a short built-in list.`}
          control={(
            <div className="settings-row-control" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {providerModels.length > 0 ? (
                <>
                  <select
                    value={isCustomModel ? 'custom' : model}
                    onChange={(e) => {
                      if (e.target.value === 'custom') {
                        setUseCustomModel(true);
                        setModel('');
                      } else {
                        setUseCustomModel(false);
                        setModel(e.target.value);
                      }
                    }}
                    disabled={isLoading}
                    className="modal-input"
                  >
                    {providerModels.map(m => (
                      <option key={m.id} value={m.id}>{m.name}</option>
                    ))}
                    <option value="custom">Custom...</option>
                  </select>

                  <PanelIconButton
                    icon={RefreshCw}
                    size={12}
                    label="Refresh models"
                    labelFontSize={11}
                    variant="outline"
                    onClick={refreshModels}
                    disabled={isLoadingModels}
                    title="Re-fetch the model list (cached for 24h)"
                    style={{ alignSelf: 'flex-start' }}
                  />

                  {isCustomModel && (
                    <input
                      type="text"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="gpt-4o"
                      disabled={isLoading}
                      className="modal-input"
                    />
                  )}
                </>
              ) : (
                <input
                  type="text"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={apiKeyManager.getDefaultModel(provider)}
                  disabled={isLoading}
                  className="modal-input"
                />
              )}
            </div>
          )}
        />
      )}

      {/* Recent OpenRouter Models */}
      {provider === 'openrouter' && recentModels.length > 0 && (
        <SettingsRow
          title="Recent"
          description="Previously used models"
          control={(
            <select
              value=""
              onChange={(e) => handleRecentModelSelect(e.target.value)}
              className="modal-input"
            >
              <option value="">Select recent...</option>
              {recentModels.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          )}
        />
      )}

      {/* Advanced Settings */}
      {showAdvanced && !onDevice && (
        <SettingsRow
          title="Endpoint"
          description="Advanced: a custom API URL"
          control={(
            <input
              type="url"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={apiKeyManager.getDefaultEndpoint(provider)}
              disabled={isLoading}
              className="modal-input"
              style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}
            />
          )}
        />
      )}

      {!onDevice && !showAdvanced && (
        <SettingsRow
          control={(
            <PanelIconButton
              icon={SlidersHorizontal}
              size={13}
              label="Show advanced settings"
              labelFontSize={11}
              onClick={() => setShowAdvanced(true)}
            />
          )}
        />
      )}

      {/* API Key Input */}
      {!onDevice && (
        <SettingsRow
          title="API Key"
          description={<>Your provider key<br />{KEY_STORAGE_NOTE}</>}
          control={(!isEditingExisting || allowKeyEdit) ? (
            <div className="settings-row-control" style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => {
                  const newKey = e.target.value;
                  setApiKey(newKey);
                  // Auto-detect provider
                  if (newKey.startsWith('sk-ant-')) handleProviderChange('anthropic');
                  else if (newKey.startsWith('sk-or-')) handleProviderChange('openrouter');
                  else if (newKey.startsWith('sk-proj-')) handleProviderChange('openai');
                }}
                placeholder="sk-..."
                disabled={isLoading}
                className="modal-input"
                style={{ paddingRight: '40px' }}
              />
              {keyEyeButton({ disabled: isLoading })}
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.75rem', color: theme.canvas.textSecondary }}>
              Using existing key
              <PanelIconButton
                icon={Pencil}
                size={13}
                label="Edit"
                labelFontSize={11}
                variant="outline"
                onClick={() => { setAllowKeyEdit(true); setShowKey(false); }}
                style={{ padding: '4px 12px' }}
              />
            </div>
          )}
        />
      )}
    </>
  );

  // A local server's presets, address and connection test: its own section.
  const localServer = provider === 'local' && (
    <SettingsSection title="Local Server Presets">
      <SettingsBlock>
        <SettingsButtons align="start">
          {localPresets.map(preset => (
            <SettingsButton
              key={preset.id}
              label={(
                <>
                  {preset.name}{' '}
                  <span style={{ opacity: 0.7 }}>:{preset.defaultPort}</span>
                </>
              )}
              active={selectedPreset?.id === preset.id}
              onClick={() => handlePresetSelect(preset)}
              disabled={isLoading}
              title={`${preset.name} on port ${preset.defaultPort}`}
              style={{ flexShrink: undefined }}
            />
          ))}
        </SettingsButtons>
      </SettingsBlock>

      {selectedPreset && (
        <SettingsNote style={{ color: theme.canvas.textPrimary }}>
          {selectedPreset.setupInstructions}
        </SettingsNote>
      )}

      <SettingsRow
        title="Endpoint"
        description="Server URL"
        control={(
          <input
            type="text"
            value={endpoint}
            onChange={(e) => setEndpoint(e.target.value)}
            placeholder="http://localhost:11434/v1/chat/completions"
            disabled={isLoading}
            className="modal-input"
            style={{ fontFamily: 'monospace', fontSize: '0.75rem' }}
          />
        )}
      />

      {/* Suggestions are choices, so they get pills like every other
          choice in the modal rather than a run of underlined text. They
          sit under the Model field they fill in. */}
      <SettingsRow
        title="Model"
        description="Model name"
        control={(
          <input
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="llama2"
            disabled={isLoading}
            className="modal-input"
          />
        )}
      >
        {selectedPreset?.commonModels.length > 0 && (
          <>
            <div className="settings-row-description" style={{ marginBottom: '6px' }}>Suggested models</div>
            <SettingsButtons align="start">
              {selectedPreset.commonModels.map(m => (
                <SettingsButton
                  key={m}
                  label={m}
                  active={model === m}
                  onClick={() => setModel(m)}
                  style={{ flexShrink: undefined }}
                />
              ))}
            </SettingsButtons>
          </>
        )}
      </SettingsRow>

      <SettingsRow
        title="Test Connection"
        control={(
          <PanelIconButton
            icon={Plug}
            size={14}
            label={isTestingConnection ? 'Testing...' : 'Test'}
            labelFontSize={11}
            variant="outline"
            onClick={testLocalConnection}
            disabled={isTestingConnection || !endpoint}
          />
        )}
      >
        {connectionTestResult && (
          result(connectionTestResult.success, connectionTestResult.message)
        )}
      </SettingsRow>
    </SettingsSection>
  );

  // After the local server's section: its optional key, then Save.
  const formTail = (
    <>
      {provider === 'local' && (
        <SettingsRow
          title="API Key"
          description={<>Optional (leave empty if not needed)<br />{KEY_STORAGE_NOTE}</>}
          control={(
            <div className="settings-row-control" style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="Optional"
                disabled={isLoading}
                className="modal-input"
                style={{ paddingRight: '40px' }}
              />
              {keyEyeButton()}
            </div>
          )}
        />
      )}

      {/* The section's one primary action, so it takes the solid variant
          — the same weight the panel gives "New" in the universe list. What
          saving said goes under it. */}
      <SettingsRow
        control={(
          <PanelIconButton
            icon={Save}
            size={14}
            label={isLoading ? 'Saving...' : isEditingExisting ? 'Save' : 'Store API Key'}
            labelFontSize={12}
            variant="solid"
            onClick={handleSubmit}
            disabled={isLoading || (!onDevice && !apiKey.trim() && !(isEditingExisting && !allowKeyEdit))}
            style={{ padding: '8px 20px' }}
          />
        )}
      >
        {results}
      </SettingsRow>
    </>
  );

  return (
    <SettingsPage>
      {existingKeyInfo && (
        <SettingsSection title="API Configuration">
          <SettingsRow
            title={(
              <div style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                backgroundColor: theme.alert.success.bg,
                color: theme.alert.success.text,
                padding: '6px 10px',
                borderRadius: '6px'
              }}>
                <CheckCircle size={16} />
                <span>API Key Configured</span>
              </div>
            )}
          />
          <SettingsRow title="Provider" control={<div className="ai-value">{existingKeyInfo.provider}</div>} />
          <SettingsRow title="Model" control={<div className="ai-value">{existingKeyInfo.model}</div>} />
          <SettingsRow
            title="Endpoint"
            description={(
              <span style={{ fontSize: '0.7rem', fontFamily: 'monospace', wordBreak: 'break-all' }}>
                {existingKeyInfo.endpoint}
              </span>
            )}
          />
          <SettingsRow
            title="Test Connection"
            control={(
              <PanelIconButton
                icon={Plug}
                size={14}
                label={isValidating ? 'Testing...' : 'Test API Key'}
                labelFontSize={11}
                variant="outline"
                onClick={handleTestKey}
                disabled={isValidating}
              />
            )}
          >
            {results}
          </SettingsRow>
          {/* Remove is not colour-coded. Destructive actions in the panel
              wear the same ghost/outline as everything else — the maroon
              hover ring is the only emphasis in this language. */}
          <SettingsRow
            title="Actions"
            control={(
              <SettingsButtons>
                <PanelIconButton
                  icon={Pencil}
                  size={14}
                  label="Update"
                  labelFontSize={11}
                  variant="solid"
                  onClick={beginEditConfiguration}
                />
                <PanelIconButton
                  icon={Trash2}
                  size={14}
                  label="Remove"
                  labelFontSize={11}
                  variant="outline"
                  onClick={handleRemoveKey}
                  disabled={isLoading}
                />
              </SettingsButtons>
            )}
          />
        </SettingsSection>
      )}

      {/* The configuration form. A local server's presets are a section of
          their own in the middle of it, so the form splits around them. */}
      {!existingKeyInfo && (provider === 'local' ? (
        <>
          <SettingsSection title="API Configuration">{formHead}</SettingsSection>
          {localServer}
          <SettingsSection>{formTail}</SettingsSection>
        </>
      ) : (
        <SettingsSection title="API Configuration">
          {formHead}
          {formTail}
        </SettingsSection>
      ))}

      <SettingsSection title="Wizard Behavior">
        {/* The description is what keeps these two apart, and a MaroonSlider has
            no room for one — so the name and description sit in the row and the
            bar sits under it, the way Label Ring does in Connections. */}
        <SettingsRow
          title="Local Model Iterations"
          description="Max tool calls per turn for local/small models. 0 = max (capped at 300)"
          slider={{
            value: maxIterationsLocal,
            min: 0,
            max: 500,
            step: 1,
            displayValue: maxIterationsLocal === 0 ? '∞' : maxIterationsLocal,
            onChange: (v) => { setMaxIterationsLocal(v); localStorage.setItem('rs.wizard.maxIterationsLocal', v); }
          }}
        />
        <SettingsRow
          title="Cloud Model Iterations"
          description="Max tool calls per turn for cloud models. 0 = max (capped at 100)"
          slider={{
            value: maxIterationsCloud,
            min: 0,
            max: 200,
            step: 1,
            displayValue: maxIterationsCloud === 0 ? '∞' : maxIterationsCloud,
            onChange: (v) => { setMaxIterationsCloud(v); localStorage.setItem('rs.wizard.maxIterationsCloud', v); }
          }}
        />
        <SettingsRow
          title="Wizard mode"
          description={(
            <>
              Plan Based ends a turn when every plan step is settled. Goal Based makes the Wizard
              declare what it is after and what would satisfy it before building, and ends on a verdict.
            </>
          )}
          control={<OptionGroup options={WIZARD_MODE_OPTIONS} value={wizardMode} onChange={setWizardMode} />}
        />
        <SettingsRow
          title="Ask The Wizard"
          description="Where an ask lands by default. The picker remembers whichever you chose last."
          control={(
            <OptionGroup
              stacked
              options={WIZARD_DESTINATION_OPTIONS}
              value={wizardDestination}
              onChange={handleWizardDestinationChange}
            />
          )}
        />
      </SettingsSection>
    </SettingsPage>
  );
};

export default AISection;
