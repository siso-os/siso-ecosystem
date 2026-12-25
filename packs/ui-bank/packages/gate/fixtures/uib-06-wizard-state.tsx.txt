import { useState } from "react";

export function TenantSignup() {
  const [currentStep, setCurrentStep] = useState(1);
  return (
    <form onSubmit={(e) => e.preventDefault()}>
      {currentStep === 1 && <input aria-label="Name" name="name" />}
      {currentStep === 2 && <input aria-label="Email" name="email" />}
      <button type="button" onClick={() => setCurrentStep(currentStep + 1)}>Next</button>
    </form>
  );
}
