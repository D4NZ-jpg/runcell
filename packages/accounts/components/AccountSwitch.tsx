'use client';

export interface AccountSwitchProps {
  name: string;
  isOn: boolean;
  isBusy: boolean;
  onDisable: () => void;
  onEnable: () => void;
}

export function AccountSwitch({
  name,
  isOn,
  isBusy,
  onDisable,
  onEnable,
}: AccountSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      className="rc-switch"
      aria-checked={isOn}
      aria-label={`Use ${name}`}
      title={isOn ? 'Disable' : 'Enable'}
      disabled={isBusy}
      onClick={isOn ? onDisable : onEnable}
    />
  );
}
