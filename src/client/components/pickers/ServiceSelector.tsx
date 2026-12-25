/**
 * Who pays, as a control. The unit is the `(service, billing mode)` pair. Deliberately not
 * rendered in the composer, where width is contested (docs/261-configurable-reviewer).
 */

import { BillingModePill } from "../BillingModePill.js";
import { ServiceLogo } from "../ServiceLogo.js";
import { Picker, PickerOption } from "./Picker.js";
import { serviceKeyOf, type ServiceChoice } from "./model-choice.js";

export function ServiceSelector({
  services,
  selected,
  onChange,
  disabled,
  idPrefix,
  fallbackLabel = "No provider",
}: {
  services: ServiceChoice[];

  selected: { serviceId: string; billingMode: string } | undefined;
  onChange: (service: ServiceChoice) => void;
  disabled?: boolean;

  idPrefix: string;

  fallbackLabel?: string;
}) {
  const selectedKey = selected ? serviceKeyOf(selected) : undefined;
  const current = services.find((s) => serviceKeyOf(s) === selectedKey);

  return (
    <Picker
      label={current?.serviceName ?? fallbackLabel}
      {...(current
        ? {

            icon: <ServiceLogo service={{ id: current.serviceId, name: current.serviceName }} />,
          }
        : {})}
      ariaLabel={`Model provider for ${idPrefix}`}
      triggerTestId={`${idPrefix}-service-trigger`}
      menuTestId={`${idPrefix}-service-menu`}
      menuWidth="w-64"
      disabled={disabled}
    >
      {services.map((service) => {
        const key = serviceKeyOf(service);
        return (
          <PickerOption
            key={key}
            label={service.serviceName}
            leading={
              <ServiceLogo service={{ id: service.serviceId, name: service.serviceName }} />
            }
            selected={key === selectedKey}
            onSelect={() => onChange(service)}
            testId={`${idPrefix}-service-option-${key}`}
            trailing={<BillingModePill billingMode={service.billingMode} />}
          />
        );
      })}
    </Picker>
  );
}
