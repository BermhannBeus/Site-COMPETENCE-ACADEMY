'use strict';

const { parsePhoneNumberFromString } = require('libphonenumber-js/max');

function validateRegistrationPhone(value, countryCode, optional = false) {
    if (optional && (value === undefined || value === null)) {
        return { valid: true, number: '' };
    }
    if (typeof value !== 'string') {
        return { valid: false, number: '' };
    }

    const phone = value.trim();
    if (!phone) {
        return optional
            ? { valid: true, number: '' }
            : { valid: false, number: '' };
    }
    if (!/^\+?\d+$/.test(phone)) {
        return { valid: false, number: '' };
    }

    const selectedCountry = typeof countryCode === 'string'
        ? countryCode.trim().toUpperCase()
        : '';
    if (selectedCountry && !/^[A-Z]{2}$/.test(selectedCountry)) {
        return { valid: false, number: '' };
    }

    const phoneNumber = parsePhoneNumberFromString(phone, selectedCountry || undefined);
    if (!phoneNumber || phoneNumber.number.slice(1).length > 15
        || (selectedCountry && phoneNumber.country !== selectedCountry)) {
        return { valid: false, number: '' };
    }

    if (phoneNumber.country === 'HT') {
        return phoneNumber.nationalNumber.length === 8
            ? { valid: true, number: phoneNumber.number }
            : { valid: false, number: '' };
    }

    return phoneNumber.isValid()
        ? { valid: true, number: phoneNumber.number }
        : { valid: false, number: '' };
}

module.exports = { validateRegistrationPhone };
