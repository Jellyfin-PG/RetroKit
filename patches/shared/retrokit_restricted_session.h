#pragma once

#include <cmath>

namespace retrokit
{
// Set by the host before the first boot of a standalone runtime instance.
// There is intentionally no unlock command. A different policy needs a fresh runtime.
class RestrictedSession
{
public:
    bool request()
    {
        if (m_boot_attempted) return false;
        m_restricted = true;
        return true;
    }

    void beginBoot() { m_boot_attempted = true; }
    bool restricted() const { return m_restricted; }
    bool allowsStateOperation(bool load) const { return !load || !m_restricted; }
    bool allowsSpeed(double ratio) const
    {
        return std::isfinite(ratio) && (!m_restricted || ratio >= 1.0);
    }

private:
    bool m_boot_attempted = false;
    bool m_restricted = false;
};
}
