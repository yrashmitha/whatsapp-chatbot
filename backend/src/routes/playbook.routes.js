'use strict';

const express = require('express');
const jwtAuth = require('../middleware/jwtAuth');
const requirePermission = require('../middleware/requirePermission');
const { get, setState, setConfig, setText } = require('../controllers/playbook.controller');

const router = express.Router();

router.put('/config',        jwtAuth, setConfig);
router.put('/text/:step',    jwtAuth, requirePermission('settings.quick_replies'), setText);
router.get('/:phone',        jwtAuth, get);
router.put('/:phone/state',  jwtAuth, setState);

module.exports = router;
